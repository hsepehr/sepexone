# Security Specification (Sepex One)

## 1. Data Invariants
1. A user document in `/users/{userId}` can only be read by `{userId}` or an admin, and cannot self-assign `role: "admin"`.
2. Listing `/users` is restricted to admins only; non-admins can never enumerate other users' wallet addresses or Telegram IDs.
3. Writing to `/listed_tokens`, `/custom_pools`, `/staking_pools`, and `/admins` requires verified admin authorization (`isAdmin()`).
4. A transaction log in `/tx_history/{txId}` must set `uid == request.auth.uid` on creation, cannot change `uid` or `createdAt` on update, and cannot transition out of terminal states (`confirmed` or `failed`) unless modified by an admin.
5. All IDs must match `^[a-zA-Z0-9_\-]+$` with length <= 128, and all timestamps must equal `request.time`.

## 2. Dirty Dozen Attack Payloads (All Expected: PERMISSION_DENIED)
1. Self-Escalation: Creating `/users/attacker` with `role: "admin"`.
2. Role Tampering: Updating `/users/attacker` to flip `role` from `"user"` to `"admin"`.
3. Cross-User Profile Read: User A reading `/users/userB`.
4. Blanket User List: Non-admin running `getDocs(collection(db, "users"))`.
5. Shadow Field Injection: Creating `/tx_history/tx1` with extra key `isAdminApproved: true`.
6. Token Listing Spoof: Non-admin creating a fake Jetton in `/listed_tokens/fake1`.
7. Pool Spoof: Non-admin creating a malicious pool in `/custom_pools/pool1`.
8. Staking Pool Spoof: Non-admin modifying `/staking_pools/pool1`.
9. Cross-Owner Tx Spoof: User A creating `/tx_history/tx2` with `uid: "userB"`.
10. Terminal State Reversal: User A updating `/tx_history/tx1` from `status: "confirmed"` back to `"pending"`.
11. Timestamp Spoofing: Creating `/tx_history/tx3` with client-forged `createdAt` instead of `request.time`.
12. ID Poisoning: Creating `/tx_history/${"a".repeat(200)}` exceeding 128 chars or containing invalid symbols.
