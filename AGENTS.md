# AGENTS.md

## Code & Comment Hygiene (Rust)

Keep all Rust source code, doc comments, inline comments, and tests focused strictly on what the code does—never on how or when it was planned, scheduled, or iterated.

- **No execution or roadmap markers**: Do not write delivery/planning tags such as `Phase 1`, `Phase-2`, `M1`/`M2`/`M3`, `Milestone`, `Batch 3`, `Sprint`, `Wave` (as a dev batch), `R3` (revision/proposal ID), `Ticket`, or `Reserved for Phase X` in code, comments, or identifiers.
- **No transient development history or stale line references**: Describe current behavior, invariants, and contracts directly rather than framing comments around pre-fix defects, `"before/after <batch>"`, `"old <cap/impl>"`, or hardcoded source line numbers (e.g., `file.rs:123-145`).
- **Keep domain and algorithm terms accurate**: Functional/algorithmic terms that describe the system itself are fine—such as two-phase parallel algorithm steps, GPU pipeline stages, state-machine phases (`SquadPhase`, `WorkerPhase`), math notation (`M0`), or game waves.
