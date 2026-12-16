# Khuu Walkie-Talkie Firestore Security Spec

## 1. Data Invariants
1. **Strict Private User Profile**: `/users/{userId}` can only be read, created, updated, or deleted by the verified user whose `request.auth.uid == userId`. No blanket `list` queries are permitted on `/users`.
2. **Bounded 2-Slot Couple Rooms**: A `/rooms/{roomId}` document has an immutable `creatorUid` (set to `request.auth.uid` on create) and a single `partnerUid` slot (initially `""`, claimable once either by a second verified Google account or by a second distinct `partnerDeviceId` on the creator's account). Once `partnerUid != ""`, only `creatorUid` and `partnerUid` can read or update the room.
3. **Deterministic Slot Isolation on `/rooms/{roomId}/members/{memberId}`**: `memberId` must be `'creator'` or `'partner'`. Only the room's `creatorUid` can write `members/creator`, and only `partnerUid` can write `members/partner`. Both members can `get` `members/creator` and `members/partner` via parent room Master Gate verification (`allow list: if false`).
4. **Master Gate & Query-Enforced Subcollection Messages**: Every `get`/`create`/`update`/`delete` on `/rooms/{roomId}/messages/{messageId}` verifies active membership on `/rooms/{roomId}` via `get()`, and `allow list` enforces `request.auth.uid in resource.data.allowedUids` (without `get()`), requiring clients to query with `where('allowedUids', 'array-contains', request.auth.uid)`.
5. **Total Array Guarding, Strict Schema & Server Timestamps**: Every document enforces exact key allowlists (`hasAll` + `hasOnly`), string `.size()` bounds, bounded list length (`allowedUids.size() >= 1 && allowedUids.size() <= 2`) with element regex validation, and server-enforced `request.time` timestamps.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Unverified email write**: `request.auth.token.email_verified = false` creating `/rooms/KH7M4P` -> `PERMISSION_DENIED`.
2. **Cross-user profile snooping**: User B `get` on `/users/{userA}` -> `PERMISSION_DENIED`.
3. **Shadow field injection on room create**: Creating `/rooms/KH7M4P` with extra `"isAdmin": true` -> `PERMISSION_DENIED`.
4. **Identity spoofing on room create**: User A creating `/rooms/KH7M4P` with `creatorUid: "userB"` -> `PERMISSION_DENIED`.
5. **Room hijack after pairing**: User C trying to overwrite `partnerUid` on an already paired room (`partnerUid != ""`) -> `PERMISSION_DENIED`.
6. **Unauthorized room read after pairing**: User C attempting `get` on paired `/rooms/KH7M4P` -> `PERMISSION_DENIED`.
7. **Client-forged timestamp**: Creating a message with `createdAt: Timestamp(2020-01-01)` instead of `request.time` -> `PERMISSION_DENIED`.
8. **ID poisoning**: Writing to `/rooms/../../../etc/passwd` or arbitrary `members/random_slot` -> `PERMISSION_DENIED`.
9. **Denial-of-wallet oversized text or unbounded array**: Creating a message with `originalText` of 10,000 chars or `allowedUids` of 50 elements -> `PERMISSION_DENIED`.
10. **Non-member message injection**: User C creating `/rooms/KH7M4P/messages/msg_1` -> `PERMISSION_DENIED`.
11. **Slot impersonation**: Partner (`uidB`) attempting to overwrite `/rooms/KH7M4P/members/creator` -> `PERMISSION_DENIED`.
12. **Unfiltered list scraping**: Client querying `/rooms/KH7M4P/messages` without `where('allowedUids', 'array-contains', uid)` -> `PERMISSION_DENIED`.
