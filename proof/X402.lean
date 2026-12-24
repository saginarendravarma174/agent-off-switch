/-
The same loss limit for x402 on EVM chains, checked by Lean 4. No libraries needed: `lean proof/X402.lean`.

What is modelled: one token, any number of prepaid channels (the batch-settlement contract), payment holds (the
auth-capture escrow) and allowances. An attacker holds every voucher key, every seller and every operator, and
may act in any order for any length of time. The account's own key is not the attacker's: on an EVM chain that
key signs every deposit, hold and allowance, and nothing can take it back.

What is proved:
  * `ceiling`  once the allowances are cleared, no sequence of steps takes more than the receipt says;
  * `tight`    that number can really be reached, so a smaller honest receipt is impossible;
  * `needs_no_allowance`  leaving an allowance in place breaks the limit.

The limit holds whether or not a withdrawal is waiting. Asking to withdraw decides when the exposure ends, not
how large it is, which is why a withdrawal that someone else started first delays the end but never raises it.
-/
namespace X402

structure Channel where
  balance : Nat
  claimed : Nat
  /-- Size of the withdrawal that is waiting, if `waiting`. -/
  pending : Nat
  waiting : Bool
  deriving Repr, DecidableEq

/-- What a channel can still pay its seller. This is the channel case of `x402Bound` in src/x402.ts. -/
def Channel.left (c : Channel) : Nat := c.balance - c.claimed

structure State where
  channels : List Channel
  /-- What an operator can still take from each hold. -/
  holds : List Nat
  allowance : Nat → Nat
  /-- Everything that has left the account for someone else. -/
  paid : Nat

def totalC : List Channel → Nat
  | [] => 0
  | c :: rest => c.left + totalC rest

def totalH : List Nat → Nat
  | [] => 0
  | h :: rest => h + totalH rest

/-- The number printed on the receipt. -/
def limit (s : State) : Nat := totalC s.channels + totalH s.holds

/-- What the stop establishes at once. The withdrawals it asks for only set the time. -/
def Stopped (s : State) : Prop := ∀ p, s.allowance p = 0

/-- One step by anybody but the account's own key. Every voucher signature is assumed to be available. -/
inductive Step : State → State → Prop
  /-- A seller claims a running total of `amount` with a voucher. -/
  | claim (s : State) (i : Nat) (h : i < s.channels.length) (amount : Nat)
      (hup : s.channels[i].claimed < amount) (hcap : amount ≤ s.channels[i].balance) :
      Step s { s with channels := s.channels.set i { s.channels[i] with claimed := amount }, paid := s.paid + (amount - s.channels[i].claimed) }
  /-- A seller gives back unclaimed money. -/
  | refund (s : State) (i : Nat) (h : i < s.channels.length) (amount : Nat) (hcap : amount ≤ s.channels[i].left) :
      Step s { s with channels := s.channels.set i { s.channels[i] with balance := s.channels[i].balance - amount } }
  /-- A withdrawal is asked for. -/
  | ask (s : State) (i : Nat) (h : i < s.channels.length) (amount : Nat)
      (hfree : s.channels[i].waiting = false) (hcap : amount ≤ s.channels[i].left) :
      Step s { s with channels := s.channels.set i { s.channels[i] with pending := amount, waiting := true } }
  /-- The waiting withdrawal is paid out to the account, capped by what is still unclaimed. -/
  | finish (s : State) (i : Nat) (h : i < s.channels.length) (hw : s.channels[i].waiting = true) :
      Step s { s with channels := s.channels.set i ({ s.channels[i] with
        balance := s.channels[i].balance - min s.channels[i].pending s.channels[i].left, pending := 0, waiting := false }) }
  /-- An operator takes part of a hold for the seller. -/
  | capture (s : State) (j : Nat) (h : j < s.holds.length) (amount : Nat) (hcap : amount ≤ s.holds[j]) :
      Step s { s with holds := s.holds.set j (s.holds[j] - amount), paid := s.paid + amount }
  /-- A hold is released by its operator, or taken back by the owner after it expires. -/
  | release (s : State) (j : Nat) (h : j < s.holds.length) :
      Step s { s with holds := s.holds.set j 0 }
  /-- Someone uses an allowance. -/
  | pull (s : State) (p amount : Nat) (h : amount ≤ s.allowance p) :
      Step s { s with allowance := fun q => if q = p then s.allowance p - amount else s.allowance q, paid := s.paid + amount }

inductive Steps : State → State → Prop
  | done (s : State) : Steps s s
  | next {a b c : State} : Step a b → Steps b c → Steps a c

theorem totalC_set (l : List Channel) (i : Nat) (h : i < l.length) (x : Channel) :
    totalC (l.set i x) + l[i].left = totalC l + x.left := by
  induction l generalizing i with
  | nil => simp at h
  | cons s rest ih =>
    cases i with
    | zero => simp [totalC]; omega
    | succ j =>
      have h' : j < rest.length := by simpa using h
      have := ih j h'
      simp [totalC]; omega

theorem totalH_set (l : List Nat) (j : Nat) (h : j < l.length) (x : Nat) :
    totalH (l.set j x) + l[j] = totalH l + x := by
  induction l generalizing j with
  | nil => simp at h
  | cons s rest ih =>
    cases j with
    | zero => simp [totalH]; omega
    | succ k =>
      have h' : k < rest.length := by simpa using h
      have := ih k h'
      simp [totalH]; omega

/-- One step keeps the allowances cleared, and money out plus money still at risk never grows. -/
theorem step_safe {a b : State} (hs : Stopped a) (h : Step a b) :
    Stopped b ∧ b.paid + limit b ≤ a.paid + limit a := by
  cases h with
  | claim i h amount hup hcap =>
    refine ⟨hs, ?_⟩
    have := totalC_set a.channels i h { a.channels[i] with claimed := amount }
    simp only [Channel.left, limit] at *
    omega
  | refund i h amount hcap =>
    refine ⟨hs, ?_⟩
    have := totalC_set a.channels i h { a.channels[i] with balance := a.channels[i].balance - amount }
    simp only [Channel.left, limit] at *
    omega
  | ask i h amount hfree hcap =>
    refine ⟨hs, ?_⟩
    have := totalC_set a.channels i h { a.channels[i] with pending := amount, waiting := true }
    simp only [Channel.left, limit] at *
    omega
  | finish i h hw =>
    refine ⟨hs, ?_⟩
    have := totalC_set a.channels i h
      { a.channels[i] with balance := a.channels[i].balance - min a.channels[i].pending a.channels[i].left, pending := 0, waiting := false }
    simp only [Channel.left, limit] at *
    omega
  | capture j h amount hcap =>
    refine ⟨hs, ?_⟩
    have := totalH_set a.holds j h (a.holds[j] - amount)
    simp only [limit] at *
    omega
  | release j h =>
    refine ⟨hs, ?_⟩
    have := totalH_set a.holds j h 0
    simp only [limit] at *
    omega
  | pull p amount h =>
    have h0 := hs p
    refine ⟨?_, ?_⟩
    · intro q
      show (if q = p then a.allowance p - amount else a.allowance q) = 0
      split
      · omega
      · exact hs q
    · simp only [limit]; omega

theorem steps_safe {a b : State} (hs : Stopped a) (h : Steps a b) :
    Stopped b ∧ b.paid + limit b ≤ a.paid + limit a := by
  induction h with
  | done => exact ⟨hs, Nat.le_refl _⟩
  | next first _ ih =>
    have one := step_safe hs first
    have more := ih one.1
    exact ⟨more.1, Nat.le_trans more.2 one.2⟩

/-- **The receipt is a ceiling.** With the allowances cleared, whatever anyone does, at most `limit` more leaves. -/
theorem ceiling {a b : State} (hs : Stopped a) (h : Steps a b) : b.paid ≤ a.paid + limit a := by
  have := (steps_safe hs h).2
  omega

theorem Steps.trans {a b c : State} (h : Steps a b) (h' : Steps b c) : Steps a c := by
  induction h with
  | done => exact h'
  | next f _ ih => exact .next f (ih h')

/-- Sellers working with the thief can empty every channel. -/
theorem drain_channels (s : State) : ∃ t, Steps s t ∧ t.paid = s.paid + totalC s.channels ∧ t.holds = s.holds := by
  suffices H : ∀ (rest before : List Channel) (s : State), s.channels = before ++ rest →
      ∃ t, Steps s t ∧ t.paid = s.paid + totalC rest ∧ t.holds = s.holds from H s.channels [] s (by simp)
  intro rest
  induction rest with
  | nil => intro before s _; exact ⟨s, .done s, by simp [totalC], rfl⟩
  | cons x xs ih =>
    intro before s hs
    have hi : before.length < s.channels.length := by rw [hs]; simp
    have hx : s.channels[before.length] = x := by simp [hs]
    by_cases hc : x.claimed < x.balance
    · have st := Step.claim s before.length hi x.balance (by rw [hx]; exact hc) (by rw [hx]; exact Nat.le_refl _)
      have hset : s.channels.set before.length { s.channels[before.length] with claimed := x.balance }
          = (before ++ [{ x with claimed := x.balance }]) ++ xs := by
        rw [hx, hs]; simp
      obtain ⟨t, h1, h2, h3⟩ := ih (before ++ [{ x with claimed := x.balance }])
        { s with channels := s.channels.set before.length { s.channels[before.length] with claimed := x.balance },
                 paid := s.paid + (x.balance - s.channels[before.length].claimed) } hset
      refine ⟨t, .next st h1, ?_, h3⟩
      rw [h2]
      simp only [totalC, Channel.left, hx]
      omega
    · obtain ⟨t, h1, h2, h3⟩ := ih (before ++ [x]) s (by simp [hs])
      refine ⟨t, h1, ?_, h3⟩
      have : x.left = 0 := by unfold Channel.left; omega
      rw [h2]; simp [totalC, this]

/-- Operators working with the thief can take every hold in full. -/
theorem drain_holds (s : State) : ∃ t, Steps s t ∧ t.paid = s.paid + totalH s.holds := by
  suffices H : ∀ (rest before : List Nat) (s : State), s.holds = before ++ rest →
      ∃ t, Steps s t ∧ t.paid = s.paid + totalH rest from H s.holds [] s (by simp)
  intro rest
  induction rest with
  | nil => intro before s _; exact ⟨s, .done s, by simp [totalH]⟩
  | cons x xs ih =>
    intro before s hs
    have hi : before.length < s.holds.length := by rw [hs]; simp
    have hx : s.holds[before.length] = x := by simp [hs]
    have st := Step.capture s before.length hi x (by rw [hx]; exact Nat.le_refl _)
    have hset : s.holds.set before.length (s.holds[before.length] - x) = (before ++ [0]) ++ xs := by
      rw [hx, hs]; simp
    obtain ⟨t, h1, h2⟩ := ih (before ++ [0]) { s with holds := s.holds.set before.length (s.holds[before.length] - x), paid := s.paid + x } hset
    refine ⟨t, .next st h1, ?_⟩
    rw [h2]
    simp only [totalH]
    omega

/-- **The ceiling is exact.** No smaller number would be true. -/
theorem tight (s : State) : ∃ t, Steps s t ∧ t.paid = s.paid + limit s := by
  obtain ⟨m, h1, h2, h3⟩ := drain_channels s
  obtain ⟨t, h4, h5⟩ := drain_holds m
  refine ⟨t, h1.trans h4, ?_⟩
  rw [h5, h2, h3]
  simp only [limit]
  omega

/-- An allowance left in place breaks the limit: nothing in escrow, and 1 still leaves. -/
theorem needs_no_allowance : ∃ a b, limit a = 0 ∧ Steps a b ∧ b.paid = 1 :=
  ⟨⟨[], [], fun _ => 1, 0⟩, _, rfl, .next (.pull _ 0 1 (Nat.le_refl 1)) (.done _), rfl⟩

#print axioms ceiling
#print axioms tight

end X402
