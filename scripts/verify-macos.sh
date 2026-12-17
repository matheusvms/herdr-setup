#!/bin/bash
# Test the normal entry point with an empty Herdr profile on a disposable Mac.
set -euo pipefail
export HERDR_APP_HOME="$RUNNER_TEMP/herdr-profile"
export HC_HOME="$RUNNER_TEMP/herdr-core"
export PATH="$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
./install-macos.sh
herdr-app status
cli="$HOME/.local/share/herdr-setup/powr/$(git rev-parse --short=12 HEAD)"
python3 "$cli/tests/test_macos_notifications.py"
python3 scripts/verify_mac_notifications.py
python3 scripts/verify_tab_move.py
python3 "$cli/switchr.py" list --no-usage --json >"$RUNNER_TEMP/accounts.json"
python3 - "$RUNNER_TEMP/accounts.json" <<'PY'
import json, sys
rows=json.load(open(sys.argv[1]))
if isinstance(rows,dict):
    rows=rows["accounts"]
assert any(r["kind"]=="codex" and r["name"]=="secondary" and r["pending"] for r in rows),rows
PY
for exe in gh agy claude codex grok; do "$exe" --version; done
herdr-app do mod.open --name remote-control
herdr-app do mod.open --name remote-control
python3 "$cli/bridge.py" --app launch
python3 "$cli/bridge.py" --app status > "$RUNNER_TEMP/browser.json"
python3 - "$RUNNER_TEMP/browser.json" <<'PY'
import json,sys
status=json.load(open(sys.argv[1]))
assert status["bridge"],status
PY
node --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const profile = process.env.HERDR_APP_HOME;
const {render} = await import(pathToFileURL(path.join(profile, 'mods/reader/renderer/render.mjs')));
const blocks = await render({root:profile, file:path.join(profile, 'example.md'),
  text: ['# Smoke test', '```mermaid', 'flowchart LR', ' A-->B', '```'].join('\n')});
assert.ok(blocks.some(b => b.type === 'image'), JSON.stringify(blocks));
JS
python3 - <<'PY'
import json, os
from pathlib import Path
profile=Path(os.environ["HERDR_APP_HOME"])
p=profile/"settings.json"
settings=json.loads(p.read_text())
assert settings["zoom"]==1.2
settings["font_ligatures"]=True
p.write_text(json.dumps(settings))
PY
python3 "$cli/switchr.py" add codex custom
./install-macos.sh
python3 "$cli/switchr.py" list --no-usage --json | python3 -c 'import json,sys; assert any(a["name"]=="custom" and a["pending"] for a in json.load(sys.stdin))'
python3 - <<'PY'
import json, os, subprocess
from pathlib import Path
profile=Path(os.environ["HERDR_APP_HOME"])
status=json.loads(subprocess.check_output(["herdr-app","status"]))
assert status["layout"]=="main-powr",status
assert not status.get("errors"),status["errors"]
assert json.loads((profile/"settings.json").read_text())["zoom"]==1.2
assert json.loads((profile/"settings.json").read_text())["font_ligatures"] is True
assert json.loads((profile/"shared.json").read_text())["powr.modules"]["switchr"]
assert (profile/"mods/md-files/main.js").is_file()
assert (profile/"mods/viewr/link.js").is_file()
assert (profile/"mods/dictate/dictate.sh").is_file()
assert (profile/"mods/code/main.js").is_file()
assert (profile/"mods/jobs/main.js").is_file()
assert (profile/"mods/transfers/transfer.sh").is_file()
assert (profile/"mods/sections/main.js").is_file()
PY
python3 - <<'PY'
import json, os, subprocess
from pathlib import Path
app = Path(os.environ['HERDR_APP_HOME'])
layout = json.loads((app / 'layouts/main-powr.json').read_text())
assert 'file-preview' in layout['link_handlers']
def walk(node):
    yield node
    for child in node.get('children', []):
        yield from walk(child)
nodes = {n['id']: n for n in walk(layout) if 'id' in n}
assert nodes['main']['content']['pane']['header']['content']['mod'] == 'preview-pane'
assert nodes['document-preview']['content'] == {'mod':'file-preview','props':{'docked':True}}
assert os.access(app / 'mods/file-preview/render-mac', os.X_OK)
for mod in ['file-preview', 'preview-pane']:
    subprocess.run(['herdr-app','check', app/'mods'/mod],check=True)
PY
