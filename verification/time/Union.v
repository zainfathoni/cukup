From Coq Require Import List ZArith Lia Sorting.Mergesort Sorting.Permutation Sorting.Sorted.
Import ListNotations.
Open Scope Z_scope.

Definition interval := (Z * Z)%type.
Definition hit (t : Z) (i : interval) := (fst i <=? t) && (t <? snd i).
Definition covered t := existsb (hit t).
Definition bit (b : bool) : Z := if b then 1 else 0.
Fixpoint count (t : Z) (xs : list interval) : Z :=
  match xs with [] => 0 | i :: rest => bit (hit t i) + count t rest end.

Module ByStart <: Orders.TotalLeBool.
  Definition t := interval.
  Definition leb (x y : t) := fst x <=? fst y.
  Lemma leb_total x y : leb x y = true \/ leb y x = true.
  Proof. unfold leb; rewrite !Z.leb_le; lia. Qed.
End ByStart.
Module S := Sort ByStart.

(* The newest output interval is at the head, instead of the end of an array. *)
Definition push (acc : list interval) (i : interval) :=
  match acc with
  | [] => [i]
  | h :: tail => if snd h <? fst i then i :: acc
                 else (fst h, Z.max (snd h) (snd i)) :: tail
  end.
Definition valid (i : interval) := fst i <? snd i.
Definition union xs := rev (fold_left push (S.sort (filter valid xs)) []).

(* All finished intervals are silent at and after the next start. *)
Definition ready (acc : list interval) (x : Z) :=
  match acc with
  | [] => True
  | h :: tail => fst h <= x /\ forall t, x <= t -> count t tail = 0
  end.

Lemma advance acc i y : ready acc (fst i) -> fst i <= y -> ready (push acc i) y.
Proof.
  destruct acc as [|h tail]; cbn [ready push]; intros H L.
  - split; auto.
  - destruct H as [A B]. destruct (snd h <? fst i) eqn:E; cbn [ready fst].
    + split; auto. intros t T. apply Z.ltb_lt in E. cbn [count].
      rewrite B by lia. unfold hit. destruct (Z.ltb_spec t (snd h)); [lia|].
      destruct (fst h <=? t); reflexivity.
    + split; [lia|]. intros; apply B; lia.
Qed.

Lemma step acc i t : ready acc (fst i) ->
  count t (push acc i) = if hit t i then 1 else count t acc.
Proof.
  destruct acc as [|h tail]; cbn [ready push count]; intro H.
  - destruct (hit t i); reflexivity.
  - destruct H as [A B]. destruct (snd h <? fst i) eqn:E; cbn [count].
    + destruct (hit t i) eqn:F; [|reflexivity].
      unfold hit in *. apply Bool.andb_true_iff in F as [L _].
      apply Z.leb_le in L. apply Z.ltb_lt in E. rewrite B by lia.
      destruct (Z.ltb_spec t (snd h)); [lia|]. destruct (fst h <=? t); reflexivity.
    + apply Z.ltb_ge in E. unfold hit, bit; cbn [fst snd].
      destruct (fst i <=? t) eqn:F.
      * apply Z.leb_le in F. rewrite B by lia.
        replace (fst h <=? t) with true by (symmetry; apply Z.leb_le; lia).
        destruct (Z.ltb_spec t (snd i)), (Z.ltb_spec t (snd h)),
          (Z.ltb_spec t (Z.max (snd h) (snd i))); try reflexivity; lia.
      * apply Z.leb_gt in F.
        replace (t <? Z.max (snd h) (snd i)) with true by (symmetry; apply Z.ltb_lt; lia).
        replace (t <? snd h) with true by (symmetry; apply Z.ltb_lt; lia). reflexivity.
Qed.

Lemma sweep t xs : StronglySorted (fun i j => is_true (ByStart.leb i j)) xs -> forall acc,
  Forall (fun i => ready acc (fst i)) xs ->
  count t (fold_left push xs acc) = if covered t xs then 1 else count t acc.
Proof.
  intro H. induction H as [|i xs H IH L]; intros acc R; [reflexivity|].
  inversion R; subst. cbn [fold_left]. rewrite IH.
  - rewrite step by assumption. unfold covered. cbn [existsb].
    destruct (hit t i), (existsb (hit t) xs); reflexivity.
  - eapply Forall_impl; [|exact L]. intros j J. apply advance; [assumption|].
    apply Z.leb_le; exact J.
Qed.

Lemma perm_count t xs ys : Permutation xs ys -> count t xs = count t ys.
Proof. intro H; induction H; cbn [count]; lia. Qed.

Lemma prepare t xs : covered t (S.sort (filter valid xs)) = covered t xs.
Proof.
  apply Bool.eq_true_iff_eq. unfold covered. rewrite !existsb_exists.
  split; intros [i [I H]]; exists i; split; auto.
  - apply (Permutation_in i (Permutation_sym (S.Permuted_sort _))) in I.
    apply filter_In in I. tauto.
  - apply (Permutation_in i (S.Permuted_sort _)). apply filter_In. split; auto.
    unfold hit in H. apply Bool.andb_true_iff in H as [L R].
    apply Z.leb_le in L. apply Z.ltb_lt in R. unfold valid. apply Z.ltb_lt. lia.
Qed.

Theorem exact_union xs t : count t (union xs) = bit (covered t xs).
Proof.
  unfold union. rewrite <- (perm_count t _ _ (Permutation_rev _)).
  rewrite sweep.
  - rewrite prepare. reflexivity.
  - apply S.StronglySorted_sort. intros a b c A B. unfold is_true, ByStart.leb in *.
    apply Z.leb_le in A, B. apply Z.leb_le. lia.
  - apply Forall_forall. intros; exact I.
Qed.

Corollary no_double_count xs t : count t (union xs) <= 1.
Proof. rewrite exact_union. destruct (covered t xs); cbv; discriminate. Qed.

Corollary repeat_history xs t : count t (union (xs ++ xs)) = count t (union xs).
Proof. rewrite !exact_union. unfold covered. rewrite existsb_app, Bool.orb_diag. reflexivity. Qed.

Print Assumptions exact_union.
Print Assumptions no_double_count.
Print Assumptions repeat_history.
