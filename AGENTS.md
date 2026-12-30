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
./project health [<version>]   # Lesender Health-Check von bluetti.0 (siehe unten)
./project deploy <version|feature-tag>   # Veröffentlichte npm-Version auf bluetti.0 ausrollen (siehe unten)
./project rollback             # Gemerkte vorherige Version ausrollen
./project admin-probe          # Admin-Weg lesend prüfen
./project live-sha             # Commit-SHA der laufenden Version ausgeben, lesend (siehe unten)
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

## health
```
./project health [<version>]
```

Prüft die Instanz `bluetti.0` ausschließlich lesend (`GET /get/<id>` der ioBroker
Simple API, Timeout 10 s je Abruf). Ohne `<version>` (Format `MAJOR.MINOR.PATCH`)
gilt `current` aus der Zustandsdatei. Je Bedingung eine Zeile `ok|FAIL <name>: <ist> (soll <soll>)`,
zuletzt `health: ok` bzw. `health: FAIL`. Exit 0 grün, 1 rot (auch bei nicht erreichbarer
API, HTTP ≠ 200, Timeout oder ungültigem JSON, mit Grund), 2 Konfigurations-/Aufruffehler.

Grün nur, wenn alle drei gelten:

1. `system.adapter.bluetti.0.alive` ist `true`.
2. `common.installedVersion` von `system.adapter.bluetti.0` ist die erwartete Version.
3. Die Poll-Schleife läuft: `jetzt − bluetti.0.info.connection.ts < 2 × max(native.pollInterval, 900 s)`
   (`pollInterval` fehlt → 300 s). 900 s ist das Backoff-Maximum des Adapters
   (`DEFAULT_MAX_BACKOFF_MS`); die Schleife kann nach einem Fehler stehen bleiben, deshalb zählt
   der Zeitstempel, nicht nur `alive`.

Telemetrie-Regel: Ist `baseline.telemetryFresh` in der Zustandsdatei `true` und liegt
`deployed_at` mindestens 15 min (Beobachtungsfenster) zurück, muss
`bluetti.0.health.telemetryFresh` `true` sein, sonst rot. Sonst wird der Wert nur als
`info telemetryFresh: <val>` gemeldet. Von der Instanz wird nie mehr ausgegeben als diese Felder.

Betreiberdatei (außerhalb des Repos, keine IP und keine Zugangsdaten im Repo): Pfad aus
`BLUETTI_OPS_ENV`, Default `~/.config/iobroker-bluetti/ops.env`. Format `KEY=VALUE` je Zeile,
`#`-Kommentare und Leerzeilen werden ignoriert.

```
IOB_HOST=<host>
IOB_SIMPLE_API_PORT=<port>
IOB_ADMIN_PORT=<port>
IOB_HOST_OBJECT=<system.host.…>
IOB_SECRET_FILE=<pfad>
BLUETTI_STATE_FILE=<pfad>
```

`health` braucht `IOB_HOST`, `IOB_SIMPLE_API_PORT` und `BLUETTI_STATE_FILE`; `deploy`, `rollback`,
`admin-probe` und `live-sha` verlangen alle sechs Schlüssel. Fehlt die Datei oder ein Pflichtschlüssel, endet
`health` mit Exit 2 und nennt Datei bzw. Schlüssel.

Zustandsdatei (`BLUETTI_STATE_FILE`, JSON, schreiben `deploy` und `rollback`; `health` liest nur,
eine fehlende Datei ist kein Fehler):

```
{"current": "<x.y.z>", "previous": "<x.y.z>", "previous_config": "<dateiname>|null", "deployed_at": "<ISO-UTC>|null", "baseline": {"telemetryFresh": true, "at": "<ISO-UTC>"}, "last_action": {"kind": "deploy|rollback", "target": "<x.y.z>", "at": "<ISO-UTC>", "result": "running|ok|rolled_back|failed"}}
```

`previous_config` ist der Dateiname der Sicherung, deren Einstellungen zu `previous` gehören, sonst `null`.
Werte aus den Einstellungen stehen nie in der Zustandsdatei.

## Sicherung der Einstellungen
`deploy` und `rollback` sichern vor jeder Änderung `native` von `system.adapter.bluetti.0`. Gelesen und
geschrieben wird nur über den Admin-Zugang (`getObject`, `setObject`): Die Simple API lässt die Felder aus
`protectedNative` weg, darunter `oauthClientSecret`.

- Ablage: Verzeichnis `config-snapshots` neben der Zustandsdatei, Modus 700.
- Je Sicherung eine neue Datei `<version>-<ISO-UTC, ':' und '.' durch '-' ersetzt>.json` (z. B.
  `1.1.2-2026-12-30T22-10-00-000Z.json`), Modus 600; eine vorhandene Datei wird nie überschrieben.
- Format: `{"instance": "system.adapter.bluetti.0", "version": "<x.y.z>", "at": "<ISO-UTC>", "native": {…}}`
- Zurückgespielt wird nach dem erfolgreichen `cmdExit` und vor dem Tausch von `current`/`previous`: `native`
  wird vollständig ersetzt (`setObject`), davor steht die Zeile
  `MUTATION <iso> setObject system.adapter.bluetti.0 (native aus <dateiname>)`. Ist `native` schon gleich, wird
  nichts geschrieben, weil jedes Schreiben die Instanz neu startet.

**Die Sicherung enthält Zugangsdaten** (das Secret verschlüsselt wie in ioBroker). Sie gehört nie in Repo, Log
oder Ticket. Alte Dateien löscht man von Hand, nie die in `previous_config` genannte. Fehlt diese Datei, bricht
`rollback` ab; wer ohne sie zurückrollen will, setzt `previous_config` auf `null`.

## deploy, rollback, admin-probe
```
./project deploy <version|feature-tag>
./project rollback
./project admin-probe
./project live-sha
```

`deploy`, `rollback` und `admin-probe` laufen über die Admin-Oberfläche von ioBroker (OAuth-Login,
WebSocket, `cmdExec` der ioBroker-CLI auf `IOB_HOST_OBJECT`). Zugangsdaten stehen in `IOB_SECRET_FILE` (Zeilen
`username: <wert>` und `passwort: <wert>`); Benutzername, Passwort, Token und WebSocket-URL
erscheinen nie in Ausgabe, Log oder Zustandsdatei. Die Admin-Oberfläche hat ein selbstsigniertes,
abgelaufenes Zertifikat (lautet auf `iobroker`); deshalb setzt `./project` `NODE_TLS_REJECT_UNAUTHORIZED=0`
nur für diese drei Befehle, nie für `check`, `smoke`, `health` und `live-sha`.

**`deploy <version|feature-tag>`** (Abweichung von ENGINEERING §5: nur **veröffentlichte** npm-Versionen; ein
unveröffentlichter Stand braucht erst ein Release mit Pascals Go). Jede Logzeile trägt einen
ISO-UTC-Zeitstempel.

Statt `MAJOR.MINOR.PATCH` geht ein Feature-Tag `<feature-id>-v<n>`. Es wird vor allem anderen über Git aufgelöst
(das Tag muss lokal vorhanden sein):

- Ausgerollt wird die `version` aus `package.json` am Tag.
- Der Adapter-Stand am Tag muss dem von `v<version>` entsprechen: `src` (ohne `*.test.ts`), `admin` und
  `io-package.json`. Sonst wäre durch das Tag Code belegt, der nie lief.
- Fehlt das Tag oder `v<version>`, ist die Version nicht lesbar oder weicht der Stand ab: Exit 2 ohne
  Admin-Kontakt; bei Abweichung nennt die Meldung die Dateien.
- Danach läuft `deploy` wie mit der Version. Die Zustandsdatei enthält nur Versionen, nie das Tag; eine
  Logzeile nennt Tag, Kurz-SHA und Version.

Reihenfolge:

1. Format `MAJOR.MINOR.PATCH` und `npm view iobroker.bluetti@<version> version` müssen die Version liefern,
   sonst Exit 2 (bis hierhin kein Admin-Kontakt).
2. Vorher-Stand über die Simple API: `installedVersion` (wird `previous`) und `telemetryFresh` (Baseline).
3. Login, WebSocket, `getUserPermissions`; `other.execute` muss `true` sein, sonst Exit 2 ohne Mutation.
4. Einstellungen unter der vorherigen Version sichern (siehe oben); eine Logzeile nennt den Dateinamen. Scheitert
   Lesen oder Schreiben oder fehlt `native`: Exit 2 ohne Installation, Zustandsdatei unverändert.
5. Zustandsdatei schreiben (`previous` = `current` = vorherige Version, `previous_config` = Sicherung aus 4,
   `last_action` = `running`), atomar, Modus 600.
6. Zeile `MUTATION <iso> url iobroker.bluetti@<version>`, dann `cmdExec` (Timeout 600 s bis `cmdExit`).
7. Bei `cmdExit` 0: `current` und `deployed_at` setzen, `health` auf die Version alle 15 s, höchstens 300 s.
   Erstes Grün: `result` = `ok`, `deploy: ok <vorher> -> <version>`, Exit 0. Nach vorn wird nichts zurückgespielt,
   die Einstellungen bleiben, wie sie sind.
8. Install-Fehler, Timeout oder `health` nach 300 s rot: Zeile `AUTO-ROLLBACK <iso>`, Rollback auf `previous`.
   Er spielt die Sicherung aus 4 zurück, sichert vorher nichts und setzt nach dem Tausch `previous_config` auf
   `null`. Grün: `result` = `rolled_back`, Exit 1. Gescheitert: Exit 3.

`deploy` auf die bereits installierte Version ist erlaubt. Installiert wird immer mit `url iobroker.bluetti@<version>`
(npm-Installation genau dieser Version, Upload, Objekt-Upgrade), nie mit `upgrade` oder `install`.

**`rollback`** braucht eine Zustandsdatei mit `previous` und `current` (sonst Exit 2). Reihenfolge:

1. Die in `previous_config` genannte Sicherung laden, noch vor dem Admin-Kontakt. Fehlt die Datei, ist sie kein
   gültiges JSON oder ist `native` kein Objekt: Exit 2 ohne Änderung. Ohne `previous_config` (bzw. `null`) bleiben
   die Einstellungen unverändert, eine Logzeile sagt das.
2. Login und `execute` wie bei `deploy`.
3. Die aktuellen Einstellungen unter `current` sichern. Scheitert das: Exit 2 ohne Änderung.
4. `previous` installieren, die Sicherung aus 1 zurückspielen, dann `current` und `previous` tauschen.
   `previous_config` zeigt danach auf die Sicherung aus 3, `deployed_at` wird gesetzt.
5. `health` wie oben abwarten: grün `rollback: ok`, Exit 0.

Bei Install-Fehler, gescheitertem Zurückspielen oder rotem `health` steht `result` auf `failed`, die Zeile
`ROLLBACK FEHLGESCHLAGEN – keine weiteren Versuche` erscheint und der Exit-Code ist 3; das gilt auch für den
Auto-Rollback. Es folgt kein weiterer Versuch. Scheitert das Zurückspielen, nennt eine Logzeile Grund und Pfad der
Sicherung, und `current`, `previous` und `previous_config` bleiben ungetauscht: Ein erneutes `./project rollback`
installiert und spielt noch einmal zurück. Weil ein erfolgreicher `rollback` tauscht, bringt ein zweiter Aufruf
direkt danach die Version samt ihren Einstellungen wieder, von der zurückgerollt wurde.

**`admin-probe`** ist rein lesend: Login, WebSocket, `getUserPermissions`, `cmdExec version bluetti`. Ausgabe
`execute: <bool>` und `installed: <version>`; Exit 0 nur bei `execute` true und `cmdExit` 0, sonst 1
(Login- oder Konfigurationsfehler: 2).

Exit-Codes `deploy`/`rollback`: 0 ok, 1 zurückgerollt (nur `deploy`), 2 Konfigurations-/Aufruf-/Berechtigungsfehler
ohne Mutation, 3 Rollback gescheitert (manuelles Eingreifen nötig).

**`live-sha`** ist das Kommando, das die laufende Commit-SHA ausgibt. Es ist rein lesend: Es liest
`installedVersion` über die Simple API und die Commits aus Git, ohne Admin-Kontakt und ohne Zustandsdatei.
Entspricht `installedVersion` der Version in `package.json` von `HEAD`, ist es die SHA von `HEAD`, sonst die SHA
des Commits von `v<installedVersion>`. stdout enthält bei Erfolg genau diese eine Zeile (40 Hex-Zeichen), sonst
nichts. Exit 0 ok; 1 nicht feststellbar, stdout leer und Grund auf stderr (API nicht erreichbar, Version oder
Tag fehlt, Git-Fehler, Betreiberdatei fehlt oder unvollständig); 2 bei Argumenten.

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

## Release
npm- und ioBroker-Releases sind Stufe L und brauchen Pascals Go vor dem Merge des Release-PR.

1. Release-PR `chore: release vX.Y.Z` als ein Commit über `main`: `version` in `package.json`,
   `package-lock.json` (beide Felder) und `io-package.json`, `news["X.Y.Z"]` in `io-package.json`
   mit denselben Sprachen wie die Vorversion, im README `### **WORK IN PROGRESS**` ersetzt durch
   `### X.Y.Z (<Datum>)`.
2. Nach dem Go Merge über das Gate (`gate-merge --github … --reviewed-sha <head>`).
3. Annotiertes Tag auf die Merge-SHA: `git tag -a vX.Y.Z <merge-sha> -m "Release vX.Y.Z"`, dann
   `git push origin vX.Y.Z`. Ein gepushtes Tag wird nicht verschoben; ein Fehler geht als neue
   Patch-Version raus.
4. Das Tag startet `test-and-release.yml`. `deploy` hängt an `check-and-lint` und `adapter-tests`
   (Ubuntu und Windows), publiziert per Trusted Publishing (OIDC, ohne npm-Token) mit Provenance
   und legt das GitHub-Release an. Dessen Text ist der Body des Release-Commits.
   `adapter-tests-macos` läuft mit, hält `deploy` aber nicht auf, weil GitHub für macOS nicht
   verlässlich Runner bereitstellt. Der Lauf kann deshalb rot sein, obwohl `deploy` grün ist.
   `scripts/ops/release-workflow.test.mjs` hält das fest.
5. Das ioBroker-latest-Repo übernimmt die Version von npm, ohne PR.

`npm run release` wird nicht verwendet: Es pusht direkt auf das geschützte `main`.

## Schutz von main
main ist protected: PR-Pflicht, Required Checks `check-and-lint`,
`adapter-tests (22.x, ubuntu-latest)`, `adapter-tests (24.x, ubuntu-latest)` und
`enforce_admins`. Die GitHub-Protection bleibt das Merge-Gate, das lokale Gate ergänzt sie.

- Hook: Variante G. Die Protection übernimmt die Rolle des Hooks; ein direkter Push
  auf `main` wird abgelehnt. Es gibt keinen `pre-receive`-Hook.
- `gate-audit` gilt für bluetti nicht, weil Bot-PRs (Dependabot, ioBroker-Bot) ohne
  Gate-Notiz über die Protection mergen.

## Auto-Merge für Dependabot
Der Workflow `.github/workflows/automerge-dependabot.yml` ist der einzige Auto-Merge-Weg. Er läuft
auf `pull_request`, nur für `dependabot[bot]`, und mergt per Squash, sobald die Checks grün sind.
Die Regeln stehen in `.github/auto-merge.yml`: `production` bis `semver:patch`, `development` und
`package-lock` bis `semver:minor`. Major-Updates werden nie automatisch gemergt.
Die Action ist per Versions-Tag `@v1` eingebunden, nicht per SHA: Der ioBroker-Repochecker verlangt bei
ioBroker-Actions einen Ref wie `@v1` (E8918), `scripts/ops/auto-merge-policy.test.mjs` schlägt sonst fehl.
`scripts/ops/auto-merge-policy.test.mjs` (Teil von `./project check`) hält diese Regeln fest und
schlägt fehl, sobald eine Workflow-Datei den Base-Kontext-Trigger nutzt (Issue #189).
Stoppschalter bei einem Fehl-Merge: `gh workflow disable "Auto-Merge Dependabot PRs"`, danach ein
Revert-PR über das Gate.

## Deploy und Rollback
- Beobachtungsfenster nach Deploy: 15 min.
- Snapshot-Regel: Ändert eine Änderung `native`, `instanceObjects` oder `objects` in
  `io-package.json`, braucht `deploy` vorher einen Config-Snapshot der Instanz, den
  `rollback` zurückspielt. Die Regel ist erfüllt (siehe „Sicherung der Einstellungen“);
  eine solche Änderung ist wegen des Snapshots kein Go-Fall mehr. Gesichert und zurückgespielt
  wird `native`. Neu angelegte Objekte bleiben nach `rollback` stehen; der Plan des Features
  nennt, wer sie löscht.

## Bei roter CI
Nicht mergen erzwingen. Logs holen (`gh pr checks`, `gh run view`), Ursache an der
Wurzel fixen, neu pushen. Nach zwei erfolglosen Fix-Runden die Card blocken, mit
dem konkreten Befund — nicht raten und weiter draufpatchen.

## Secrets
Keine Tokens/Keys in Code, Commits oder PR-Beschreibungen. BLUETTI-OAuth-
Credentials kommen zur Laufzeit aus der Adapter-Config, nie hartkodiert.
Der Secret-Scan ist Teil von `./project check`; Funde blockieren.
