/-
The loss limit, checked by Lean 4. No libraries needed: `lean proof/OffSwitch.lean`.

What is modelled: one token, any number of sessions, access keys and allowances, and every way Tempo lets
someone other than the account's main key move the account's money. An attacker holds every old key, every
IOU signer and every seller, and may act in any order for any length of time.

What is proved:
  * `ceiling`     after a complete stop, no sequence of steps takes more than the receipt says;
  * `tight`       that number can really be reached, so a smaller honest receipt is impossible;
  * `shrinks`     the limit never goes back up;
  * `needs_*`     leaving out any one part of the stop breaks the limit;
  * `no_free_lunch`  no rule that sees only the chain can protect both the owner and an honest seller.
-/
namespace OffSwitch

structure Session where
  deposit : Nat
  settled : Nat
  isOpen : Bool
  closeAt : Option Nat
  deriving Repr, DecidableEq

/-- What a session can still pay its seller. This is `exposure` in src/bound.ts. -/
def Session.left (s : Session) : Nat := if s.isOpen then s.deposit - s.settled else 0

inductive KeyState | unknown | live | revoked
  deriving DecidableEq

structure State where
  sessions : List Session
  /-- State of each access key on the chain. -/
  key : Nat → KeyState
  /-- Permissions the main key signed that anyone holding them can still use to register that key. -/
  permitted : Nat → Bool
  allowance : Nat → Nat
  now : Nat
  /-- Everything that has left the account for someone else. -/
  paid : Nat

def total : List Session → Nat
  | [] => 0
  | s :: rest => s.left + total rest

/-- The number printed on the receipt. This is `bound` in src/bound.ts. -/
def limit (s : State) : Nat := total s.sessions

/-- What `stop` in src/stop.ts establishes. -/
structure Stopped (s : State) : Prop where
  noLiveKey : ∀ k, s.key k ≠ .live
  noUnusedKey : ∀ k, s.permitted k = true → s.key k ≠ .unknown
  noAllowance : ∀ p, s.allowance p = 0

def grace : Nat := 15 * 60

/-- One step by anybody. Every IOU signature is assumed to be available to the attacker. -/
inductive Step : State → State → Prop
  /-- A seller cashes an IOU for a running total of `amount`. -/
  | settle (s : State) (i : Nat) (h : i < s.sessions.length) (amount : Nat)
      (hopen : s.sessions[i].isOpen = true) (hup : s.sessions[i].settled < amount) (hcap : amount ≤ s.sessions[i].deposit) :
      Step s { s with sessions := s.sessions.set i { s.sessions[i] with settled := amount }, paid := s.paid + (amount - s.sessions[i].settled) }
  /-- A seller closes, keeping `amount` in total; the rest returns to the account. -/
  | close (s : State) (i : Nat) (h : i < s.sessions.length) (amount : Nat)
      (hopen : s.sessions[i].isOpen = true) (hlow : s.sessions[i].settled ≤ amount) (hcap : amount ≤ s.sessions[i].deposit) :
      Step s { s with sessions := s.sessions.set i { s.sessions[i] with settled := amount, isOpen := false }, paid := s.paid + (amount - s.sessions[i].settled) }
  /-- Someone uses an allowance. -/
  | pull (s : State) (p amount : Nat) (h : amount ≤ s.allowance p) :
      Step s { s with allowance := fun q => if q = p then s.allowance p - amount else s.allowance q, paid := s.paid + amount }
  /-- A live key sends money. -/
  | keySend (s : State) (k amount : Nat) (h : s.key k = .live) :
      Step s { s with paid := s.paid + amount }
  /-- A live key gives an allowance. -/
  | keyApprove (s : State) (k p amount : Nat) (h : s.key k = .live) :
      Step s { s with allowance := fun q => if q = p then amount else s.allowance q }
  /-- A live key opens a session. -/
  | keyOpen (s : State) (k deposit : Nat) (h : s.key k = .live) :
      Step s { s with sessions := s.sessions ++ [⟨deposit, 0, true, none⟩] }
  /-- A live key adds money to a session, or adds nothing. Either way a pending close is cancelled. -/
  | keyTopUp (s : State) (k i extra : Nat) (h : s.key k = .live) (hi : i < s.sessions.length) :
      Step s { s with sessions := s.sessions.set i { s.sessions[i] with deposit := s.sessions[i].deposit + extra, closeAt := none } }
  /-- A key the main key once permitted is registered for the first time. A revoked key never comes back. -/
  | register (s : State) (k : Nat) (hp : s.permitted k = true) (h : s.key k = .unknown) :
      Step s { s with key := fun q => if q = k then .live else s.key q }
  /-- Time passes. -/
  | tick (s : State) (d : Nat) : Step s { s with now := s.now + d }
  /-- The owner asks to close. -/
  | requestClose (s : State) (i : Nat) (h : i < s.sessions.length) (hc : s.sessions[i].closeAt = none) :
      Step s { s with sessions := s.sessions.set i { s.sessions[i] with closeAt := some s.now } }
  /-- The owner takes back the rest once the wait is over. -/
  | withdraw (s : State) (i t : Nat) (h : i < s.sessions.length) (hopen : s.sessions[i].isOpen = true)
      (hc : s.sessions[i].closeAt = some t) (hw : t + grace ≤ s.now) :
      Step s { s with sessions := s.sessions.set i { s.sessions[i] with isOpen := false } }

inductive Steps : State → State → Prop
  | done (s : State) : Steps s s
  | next {a b c : State} : Step a b → Steps b c → Steps a c

/-- Replacing one session changes the total by exactly that session's change. -/
theorem total_set (l : List Session) (i : Nat) (h : i < l.length) (x : Session) :
    total (l.set i x) + l[i].left = total l + x.left := by
  induction l generalizing i with
  | nil => simp at h
  | cons s rest ih =>
    cases i with
    | zero => simp [total]; omega
    | succ j =>
      have h' : j < rest.length := by simpa using h
      have := ih j h'
      simp [total]; omega

/-- One step keeps the account stopped, and money out plus money still at risk never grows. -/
theorem step_safe {a b : State} (hs : Stopped a) (h : Step a b) :
    Stopped b ∧ b.paid + limit b ≤ a.paid + limit a := by
  obtain ⟨hlive, hunused, hallow⟩ := hs
  cases h with
  | settle i h amount hopen hup hcap =>
    refine ⟨⟨hlive, hunused, hallow⟩, ?_⟩
    have := total_set a.sessions i h { a.sessions[i] with settled := amount }
    simp only [Session.left, hopen, limit, ite_true] at *
    omega
  | close i h amount hopen hlow hcap =>
    refine ⟨⟨hlive, hunused, hallow⟩, ?_⟩
    have := total_set a.sessions i h { a.sessions[i] with settled := amount, isOpen := false }
    simp [Session.left, hopen, limit] at *
    omega
  | pull p amount h =>
    have h0 := hallow p
    refine ⟨⟨hlive, hunused, ?_⟩, ?_⟩
    · intro q
      show (if q = p then a.allowance p - amount else a.allowance q) = 0
      split
      · omega
      · exact hallow q
    · simp only [limit]; omega
  | keySend k _ h => exact absurd h (hlive k)
  | keyApprove k _ _ h => exact absurd h (hlive k)
  | keyOpen k _ h => exact absurd h (hlive k)
  | keyTopUp k _ _ h _ => exact absurd h (hlive k)
  | register k hp h => exact absurd h (hunused k hp)
  | tick d => exact ⟨⟨hlive, hunused, hallow⟩, Nat.le_refl _⟩
  | requestClose i h hc =>
    refine ⟨⟨hlive, hunused, hallow⟩, ?_⟩
    have := total_set a.sessions i h { a.sessions[i] with closeAt := some a.now }
    simp only [Session.left, limit] at *
    omega
  | withdraw i t h hopen hc hw =>
    refine ⟨⟨hlive, hunused, hallow⟩, ?_⟩
    have := total_set a.sessions i h { a.sessions[i] with isOpen := false }
    simp [Session.left, hopen, limit] at *
    omega

theorem steps_safe {a b : State} (hs : Stopped a) (h : Steps a b) :
    Stopped b ∧ b.paid + limit b ≤ a.paid + limit a := by
  induction h with
  | done => exact ⟨hs, Nat.le_refl _⟩
  | next first _ ih =>
    have one := step_safe hs first
    have more := ih one.1
    exact ⟨more.1, Nat.le_trans more.2 one.2⟩

/-- **The receipt is a ceiling.** After a stop, whatever anyone does, at most `limit` more leaves. -/
theorem ceiling {a b : State} (hs : Stopped a) (h : Steps a b) : b.paid ≤ a.paid + limit a := by
  have := (steps_safe hs h).2
  omega

/-- The limit never goes back up. -/
theorem shrinks {a b : State} (hs : Stopped a) (h : Steps a b) : limit b ≤ limit a := by
  -- `paid` never decreases, so the sum bound gives the claim.
  have mono : ∀ {x y : State}, Step x y → x.paid ≤ y.paid := by
    intro x y h; cases h <;> simp
  have monos : ∀ {x y : State}, Steps x y → x.paid ≤ y.paid := by
    intro x y h
    induction h with
    | done => exact Nat.le_refl _
    | next f _ ih => exact Nat.le_trans (mono f) ih
  have := (steps_safe hs h).2
  have := monos h
  omega

theorem Steps.trans {a b c : State} (h : Steps a b) (h' : Steps b c) : Steps a c := by
  induction h with
  | done => exact h'
  | next f _ ih => exact .next f (ih h')

theorem total_append (l r : List Session) : total (l ++ r) = total l + total r := by
  induction l with
  | nil => simp [total]
  | cons s rest ih => simp [total, ih]; omega

/-- **The ceiling is exact.** Sellers working with the thief can reach it, so no smaller number would be true. -/
theorem tight (s : State) : ∃ t, Steps s t ∧ t.paid = s.paid + limit s := by
  -- Drain the sessions one after another; `before` are the ones already drained.
  suffices H : ∀ (rest before : List Session) (s : State), s.sessions = before ++ rest →
      ∃ t, Steps s t ∧ t.paid = s.paid + total rest from by
    obtain ⟨t, h1, h2⟩ := H s.sessions [] s (by simp)
    exact ⟨t, h1, h2⟩
  intro rest
  induction rest with
  | nil => intro before s _; exact ⟨s, .done s, by simp [total]⟩
  | cons x xs ih =>
    intro before s hs
    have hi : before.length < s.sessions.length := by rw [hs]; simp
    have hx : s.sessions[before.length] = x := by simp [hs]
    by_cases hc : x.isOpen = true ∧ x.settled < x.deposit
    · have st := Step.settle s before.length hi x.deposit (by rw [hx]; exact hc.1) (by rw [hx]; exact hc.2) (by rw [hx]; exact Nat.le_refl _)
      have hset : s.sessions.set before.length { s.sessions[before.length] with settled := x.deposit }
          = (before ++ [{ x with settled := x.deposit }]) ++ xs := by
        rw [hx, hs]; simp
      obtain ⟨t, h1, h2⟩ := ih (before ++ [{ x with settled := x.deposit }])
        { s with sessions := s.sessions.set before.length { s.sessions[before.length] with settled := x.deposit },
                 paid := s.paid + (x.deposit - s.sessions[before.length].settled) } hset
      refine ⟨t, .next st h1, ?_⟩
      rw [h2]
      simp only [total, Session.left, hc.1, ite_true, hx]
      omega
    · obtain ⟨t, h1, h2⟩ := ih (before ++ [x]) s (by simp [hs])
      refine ⟨t, h1, ?_⟩
      have : x.left = 0 := by
        unfold Session.left
        split
        · next ho => have : ¬ x.settled < x.deposit := fun h => hc ⟨ho, h⟩; omega
        · rfl
      rw [h2]; simp [total, this]

/-! ### Every part of the stop is needed

Each example meets two of the three conditions, has a limit of 0, and still loses 1. -/

def quiet : State := ⟨[], fun _ => .revoked, fun _ => false, fun _ => 0, 0, 0⟩

theorem needs_revoked_keys :
    ∃ a b, (∀ k, a.permitted k = true → a.key k ≠ .unknown) ∧ (∀ p, a.allowance p = 0) ∧ limit a = 0 ∧ Steps a b ∧ b.paid = 1 :=
  ⟨{ quiet with key := fun _ => .live }, _, by simp, by simp [quiet], rfl, .next (.keySend _ 0 1 rfl) (.done _), rfl⟩

theorem needs_no_allowance :
    ∃ a b, (∀ k, a.key k ≠ .live) ∧ (∀ k, a.permitted k = true → a.key k ≠ .unknown) ∧ limit a = 0 ∧ Steps a b ∧ b.paid = 1 :=
  ⟨{ quiet with allowance := fun _ => 1 }, _, by simp [quiet], by simp [quiet], rfl, .next (.pull _ 0 1 (Nat.le_refl 1)) (.done _), rfl⟩

/-- Revoking every key the chain knows is not enough while a signed, unused permission is still around. -/
theorem needs_burned_permissions :
    ∃ a b, (∀ k, a.key k ≠ .live) ∧ (∀ p, a.allowance p = 0) ∧ limit a = 0 ∧ Steps a b ∧ b.paid = 1 :=
  ⟨{ quiet with key := fun _ => .unknown, permitted := fun _ => true }, _, by simp, by simp [quiet], rfl,
    .next (.register _ 0 rfl rfl) (.next (.keySend _ 0 1 (by simp)) (.done _)), rfl⟩

/-! ### Why the stop can't be instant

A seller keeps IOUs off the chain. After a stop, the chain sees an IOU for `amount` and must accept or refuse it.
It can't see whether the agent signed it before the stop (the seller earned it) or a thief signed it after. -/

/-- The chain's view of a session, and the running total the honest seller really holds an IOU for. -/
structure World where
  deposit : Nat
  settled : Nat
  earned : Nat

/-- A rule for IOUs shown after a stop. It may use anything on the chain, but only what is on the chain. -/
abbrev Rule := (deposit settled amount : Nat) → Bool

/-- An honest seller can always cash what it earned before the stop. -/
def Fair (r : Rule) : Prop :=
  ∀ w : World, w.settled ≤ w.earned → w.earned ≤ w.deposit → r w.deposit w.settled w.earned = true

/-- **Any rule that is fair to honest sellers lets a thief take the whole remaining deposit**, even if nothing was earned.
So the only ways to lose less are a seller who agrees to close, or smaller deposits. -/
theorem no_free_lunch (r : Rule) (h : Fair r) (w : World) (hw : w.settled ≤ w.deposit) :
    r w.deposit w.settled w.deposit = true :=
  h ⟨w.deposit, w.settled, w.deposit⟩ hw (Nat.le_refl _)

end OffSwitch

#print axioms OffSwitch.ceiling
#print axioms OffSwitch.tight
#print axioms OffSwitch.no_free_lunch
