# Contributor review policy

## Look for harm first

Apply these five points in order. Describe a concrete failure and its impact
before asking a contributor to change their implementation.

1. **Data and security:** look for data loss, secret exposure, unauthorized
   access, unsafe input handling, and missing cleanup.
2. **Correctness:** trace real callers and edge cases; verify that the change
   preserves contracts and produces the intended result.
3. **Operations:** check resource use, failure reporting, recovery, compatibility,
   and deployment behavior under realistic conditions.
4. **Evidence:** check that tests exercise the risk, reproduce regressions, and
   report actual results; identify missing verification explicitly.
5. **Maintenance:** assess whether complexity creates a concrete future hazard;
   separate required fixes from optional style or naming suggestions.

Block a change for demonstrated harm or an unmet requirement.
Use a question or a non-blocking suggestion when evidence is incomplete.
Do not demand speculative abstractions or unrelated cleanup.
Resolve conversations before merging and retain useful review evidence.
