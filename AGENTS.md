# AGENTS.md — ioBroker.bluetti

Projekt-spezifische Anweisungen für autonome Agents (Hermes/Claude Code). Diese
Datei hat Vorrang vor generischen Persona-Defaults, solange sie dem nicht
widerspricht.

## Stack und Risikostufe
TypeScript-ioBroker-Adapter. Build via `@iobroker/adapter-dev` (`build-adapter ts`).
Quellcode in `src/`, Build-Output in `build/`.

Risikostufe **M** (ioBroker-Adapter). npm- und ioBroker-Releases sind Stufe **L**
und brauchen Pascals Go.

## Commands
Voraussetzungen: Node ≥ 22, npm, git.

```
./project check    # Prüfung vor jeder Abgabe
./project smoke    # Build + Integrationstest
```

`./project check` führt in dieser Reihenfolge aus; der erste rote Schritt beendet
mit dessen Exit-Code und der Zeile `check: FAIL <schritt>`, Erfolg endet mit `check: ok`:

1. `npm ci`
2. `npm run check` (tsc --noEmit)
3. `npm run lint`
4. `npm test`
5. `node --test scripts/ops/*.test.mjs`
6. `node scripts/ops/secret-scan.mjs`

`./project smoke` (gleiche Logik mit `smoke:`, Erfolg `smoke: ok`):

1. `npm ci`, nur wenn `node_modules/` fehlt
2. `npm run build`
3. `npm run test:integration` (startet den echten Adapter im Test-Controller, ohne Cloud-Zugang)

Ohne oder mit unbekanntem Unterbefehl gibt `./project` die Usage auf stderr aus (Exit 2).

## Workflow
Jeder autonome Lauf arbeitet in einem frischen Clone (z. B. `mktemp -d` unter
`/home/pascal/github-autopilot-workspaces/`), nie in `~/work/iobroker-bluetti`
(kann fremde WIP enthalten).

1. Branch `<feature-id>-<chunk-id>-<slug>` von aktuellem `main`.
2. Umsetzen, genau **ein Commit** über `main` (Conventional Commits: `feat:`,
   `fix:`, `docs:`, `chore:`). Liegt `main` bei Abgabe weiter, den einen Commit rebasen.
3. `./project check` grün (kein `--no-verify`, kein `[skip ci]`).
4. `git push -u origin <branch>`, dann `gh pr create --base main --fill`.
   **Kein Auto-Merge** (`gh pr merge --auto` ist verboten).

coder merged nie. rnd-lead merged nach Review nur über das Gate:

```
/home/pascal/project-plans/tools/gate-merge --github Percy2Live/ioBroker.bluetti --branch <b> --reviewed-sha <sha>
```

Das Gate arbeitet in einem frischen Clone, führt `check` und `smoke` aus, merged per
`gh pr merge --squash --match-head-commit` und schreibt die Gate-Notiz nach
`refs/notes/commits`.

## Schutz von main
main ist protected: PR-Pflicht, Required Checks `check-and-lint`,
`adapter-tests (22.x, ubuntu-latest)`, `adapter-tests (24.x, ubuntu-latest)` und
`enforce_admins`. Die GitHub-Protection bleibt das Merge-Gate, das lokale Gate ergänzt sie.

- Hook: Variante G. Die Protection übernimmt die Rolle des Hooks; ein direkter Push
  auf `main` wird abgelehnt. Es gibt keinen `pre-receive`-Hook.
- `gate-audit` gilt für bluetti nicht, weil Bot-PRs (Dependabot, ioBroker-Bot) ohne
  Gate-Notiz über die Protection mergen.

## Deploy und Rollback
- Beobachtungsfenster nach Deploy: 15 min.
- Snapshot-Regel: Ändert eine Änderung `native`, `instanceObjects` oder `objects` in
  `io-package.json`, braucht `deploy` vorher einen Config-Snapshot der Instanz, den
  `rollback` zurückspielt. Solange das fehlt, ist eine solche Änderung ein Go-Fall.

## Bei roter CI
Nicht mergen erzwingen. Logs holen (`gh pr checks`, `gh run view`), Ursache an der
Wurzel fixen, neu pushen. Nach zwei erfolglosen Fix-Runden die Card blocken, mit
dem konkreten Befund — nicht raten und weiter draufpatchen.

## Secrets
Keine Tokens/Keys in Code, Commits oder PR-Beschreibungen. BLUETTI-OAuth-
Credentials kommen zur Laufzeit aus der Adapter-Config, nie hartkodiert.
Der Secret-Scan ist Teil von `./project check`; Funde blockieren.
