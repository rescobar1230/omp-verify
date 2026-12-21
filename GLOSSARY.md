# Glossary

- **Driver**: A surface adapter that launches and observes one kind of product surface (omp or CLI) and reports structured results.
- **Run**: One isolated verification execution under the run root, owning its scratch directory, state, profile and evidence.
- **Run id**: The identifier for a run, `ov-<UTC yyyymmddHHMMss>-<6 lowercase hex>`, naming its run directory, omp profile and tmux socket.
- **Evidence**: The durable artifacts a run writes (event log, summary, pane captures) under its run directory, kept outside repository worktrees.
- **Feature map**: A repo's set of feature files defining how to reach and drive each feature for verification.
- **Pin**: The driver version named in a repo's verify config; a differing CLI version is refused before a command runs.
- **Surface**: The product kind a repo ships: omp extension, omp skill, Node CLI, Python CLI.
- **Feature candidate**: A feature `detect` found in source with the line it came from.
- **Verify skill**: A repo's `.omp/skills/verify/`: config, SKILL.md, feature map.
- **Proof**: One `proof run` end to end; its success sets `proven`.
- **Draft**: A verify skill whose config has `proven: null`.
- **Maintain pass**: One `maintain run` pass id and its report: every feature driven live, then one outcome.
- **Maintain report**: The pass's JSON record under `$OMP_VERIFY_HOME/maintain/<pass-id>/`.
- **Map drift**: The map no longer matches the product; fixed in the map and re-driven.
- **Regression**: The product no longer does what the map says; reported, the map is not edited.
- **Verified-unreachable**: A feature not reachable here, marked only with the missing prerequisite and the attempted route.
- **Outcome**: `clean`, `changed` or `blocked`; exactly one per pass.
