// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// Test stand-in for the contract-backed ("v1") session escrow, written from the MPP session spec and the ABI that
/// mppx ships, for local nodes, which have no such contract. It is not the deployed contract; the tests use that one
/// on the public test network.
contract LegacyEscrow {
    struct Channel {
        bool finalized; uint64 closeRequestedAt; address payer; address payee; address token; address authorizedSigner;
        uint128 deposit; uint128 settled;
    }
    uint64 public constant CLOSE_GRACE_PERIOD = 15 minutes;
    bytes32 constant VOUCHER = keccak256("Voucher(bytes32 channelId,uint128 cumulativeAmount)");
    mapping(bytes32 => Channel) channels;

    event ChannelOpened(bytes32 indexed channelId, address indexed payer, address indexed payee, address token, address authorizedSigner, bytes32 salt, uint256 deposit);
    event Settled(bytes32 indexed channelId, address indexed payer, address indexed payee, uint256 cumulativeAmount, uint256 deltaPaid, uint256 newSettled);
    event ChannelClosed(bytes32 indexed channelId, address indexed payer, address indexed payee, uint256 settledToPayee, uint256 refundedToPayer);

    function getChannel(bytes32 id) external view returns (Channel memory) { return channels[id]; }

    function open(address payee, address token, uint128 deposit, bytes32 salt, address signer) external returns (bytes32 id) {
        id = keccak256(abi.encode(msg.sender, payee, token, salt, signer, address(this), block.chainid));
        require(channels[id].deposit == 0 && deposit > 0);
        channels[id] = Channel(false, 0, msg.sender, payee, token, signer, deposit, 0);
        require(IERC20(token).transferFrom(msg.sender, address(this), deposit));
        emit ChannelOpened(id, msg.sender, payee, token, signer, salt, deposit);
    }
    function digest(bytes32 id, uint128 amount) public view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("Tempo Stream Channel"), keccak256("1"), block.chainid, address(this)));
        return keccak256(abi.encodePacked("\x19\x01", domain, keccak256(abi.encode(VOUCHER, id, amount))));
    }
    function settle(bytes32 id, uint128 amount, bytes calldata sig) external {
        Channel storage c = channels[id];
        require(msg.sender == c.payee && !c.finalized && amount > c.settled && amount <= c.deposit);
        address signer = c.authorizedSigner == address(0) ? c.payer : c.authorizedSigner;
        require(ecrecover(digest(id, amount), uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64])) == signer, "signature");
        uint128 delta = amount - c.settled;
        c.settled = amount;
        require(IERC20(c.token).transfer(c.payee, delta));
        emit Settled(id, c.payer, c.payee, amount, delta, amount);
    }
    function requestClose(bytes32 id) external {
        Channel storage c = channels[id];
        require(msg.sender == c.payer && !c.finalized);
        if (c.closeRequestedAt == 0) c.closeRequestedAt = uint64(block.timestamp);
    }
    function withdraw(bytes32 id) external {
        Channel storage c = channels[id];
        require(msg.sender == c.payer && !c.finalized && c.closeRequestedAt != 0 && block.timestamp >= c.closeRequestedAt + CLOSE_GRACE_PERIOD);
        c.finalized = true;
        require(IERC20(c.token).transfer(c.payer, c.deposit - c.settled));
        emit ChannelClosed(id, c.payer, c.payee, c.settled, c.deposit - c.settled);
    }
}
