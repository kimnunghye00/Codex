# Phase 9-3 — account isolation / data protection (QA only)

F-003: explicit logout verifies per-account draft/schedule/location history on server before removing identical local copies; pending or changed values are retained. If sync cannot be confirmed, logout is blocked with a retry message. Forced auth changes preserve unconfirmed owner-scoped values rather than deleting user data; these remain on the device and are not an encrypted vault. Legacy GPS flags are disabled and scoped consent retains pending revocation; native service is stopped. Existing shared-cache reset is unchanged; it does not delete cloud records. Local-only shared cache and pending native queues require additional migration/recovery review. Root is keyed by UID and blocks render during account reset. No claim of complete forensic erasure on shared devices.

F-012: remove unused legacy periodic backup writer, keep confirmed-server preparation and efficient coordinator. Per-key transactional compare against confirmed baseline prevents concurrent replacement; unknown remote keys and absent local keys are preserved, explicit empty collections still save. Conflicts remain pending instead of overwriting data; conflict resolution UI remains future work. Startup local/cloud conflict predating the baseline is not fully resolved. No production data migrated.

F-015: validate known user/profile and GPS visit fields, type/size/range constraints; legacy extra metadata remains readable and cannot be modified via these writes. GPS sample rules unchanged. Rules require coordinated app/server rollout and compatibility test. Other schema surfaces are not comprehensively audited.

F-007: no change to memory CRUD rules, client deletion logic, media deletion, or retention. Proposal: author can request deletion of own contribution, partner's contribution requires author approval; soft-delete 30 days with restore, no automatic permanent purge until separately approved. For legacy ownerless records require both approvals; immutable ownership and protection of media referenced by other memories. Await explicit user choice.

No deployment or merge. Validate with demo emulator and stability CI only.

If IndexedDB reset fails, the next app session disables native persistent Firestore cache until a successful reset. Existing database files are not exposed through the new in-memory session. Physical device inspection and forced-auth offline writes remain unverified.
