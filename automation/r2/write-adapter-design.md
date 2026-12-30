# Cloudflare R2 Write Adapter — Safety Design

Status: DRAFT — Offline development only

## Purpose
Connect the existing persistence and promotion modules to
Cloudflare R2 without weakening their safety checks.

## Generation Uploads
- Allow only approved generation file paths.
- Use atomic If-None-Match: * for every upload.
- Never overwrite or delete an existing generation file.
- Verify uploads through the existing readback checks.
- Reject failures or missing condition acknowledgements.

## Active Pointer
- Only state/current.json may be updated.
- Do not enable real pointer writes yet.
- Resolve ETag reuse (ABA) risks before enabling promotion.
- Never treat a timeout as proof that a write failed.
- Preserve the previous generation for recovery.

## Security
- No network activity when the module is imported.
- No automatic uploads, scheduling, or deployment.
- Never log credentials or sensitive configuration.
- Restrict storage operations to approved object keys.

## Storage Adapter Rules
- Provide only the storage methods required by persistence.
- Use the existing validated R2 configuration.
- Allow PutObject only for validated generation file paths.
- Send If-None-Match: * with every generation upload.
- Never retry an upload without preserving that condition.
- Treat HTTP 412 as a conflict, not a successful upload.
- Report conditionApplied: '*' only after a successful
  conditional upload; verify actual R2 behavior before use.
- Reuse the existing read-only transport for getObject
  and listObjects.
- Do not expose putPointer or generic storage write methods.
- Never expose DeleteObject.
- Keep network writes disabled during offline tests.
- Require separate approval before enabling real uploads.


## Testing
- Start with offline simulated storage.
- Test conditional writes, conflicts, timeouts, and retries.
- Test that pointer writes remain disabled.
- Require separate approval before any real R2 write.

## Project Boundaries
- Use only the isolated YouTube integration repository.
- Do not modify the actual website UAT or production.
- Do not commit, push, or deploy without approval.
