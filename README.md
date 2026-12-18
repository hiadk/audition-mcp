# Audition MCP

Let **Claude** and **ChatGPT** work inside **Adobe Audition**: open and edit files, build multitrack sessions, run any menu command or Favorite, run your own scripts, and measure loudness and silences, all from a chat.

It is an [MCP](https://modelcontextprotocol.io) server with a small panel that lives inside Audition. The two talk over a live local socket, so a call costs a fraction of a millisecond on top of whatever Audition itself needs.

> **Made by Claude.** This project was designed, written and tested by Claude, Anthropic's AI model, in a chat session at the request of the repository owner. It is unofficial: not affiliated with or endorsed by Adobe or Anthropic. "Adobe" and "Audition" are trademarks of Adobe Inc.

> **Status: 1.0.0, new.** All automated tests pass against a simulated Audition that follows Adobe's published scripting dictionary. It has **not yet been run against a real copy of Audition**: the machine it was written on does not have Audition installed. Audition's scripting interface also differs between versions. After installing, ask for an **Audition self test** (the `audition_self_test` tool) and please open an issue with what it reports if something is off.

---

## What you can ask for

- "Open `~/Podcast/ep12-raw.wav`, find every silence longer than 1.5 seconds and shorten it to half a second, then normalize and save the result as a new WAV next to it."
- "What's the integrated loudness of the file in front? Is anything clipping?"
- "Put `voice.wav` on track 1 and `music.wav` on track 2 starting at 4 seconds, mute the music and mix the session down to `final.wav`."
- "Add a marker every 30 seconds and name them Part 1, Part 2 and so on."
- "Run my Favorite 'Podcast Voice' on all WAV files in this folder and save the results in `out/`."
- "Run this script in Audition: ..." (ExtendScript, with the result returned as JSON)

## How it works

```
 Claude Desktop ─┐                                  ┌───────────────── Adobe Audition ─────────────────┐
                 ├─ MCP (stdio) ─ audition-mcp ─────┤ bridge panel ── evalScript ── scripting engine   │
 ChatGPT desktop ┘                 (Node.js)   TCP  │ (CEP extension)               (ExtendScript)     │
 ChatGPT web ── MCP (HTTP) ─────────┘       127.0.0.1                                                  │
                                                    └──────────────────────────────────────────────────┘
```

- **The server** (`server/`, plain Node.js, no dependencies) speaks MCP to the chat app.
- **The bridge panel** (`cep/`) is loaded by Audition at startup. It listens on `127.0.0.1` only and runs what the server sends in Audition's scripting engine.
- **The helper library** (`server/host-lib.jsx`) is sent into Audition once per session. It turns Audition's objects into JSON and implements the tools.

Why it is fast: one socket stays open between server and panel (no files to poll, no process started per call), the helper library is loaded once, and several steps can travel in a single request (`audition_batch`). Measured by the test suite, everything outside Audition costs about **0.3 ms per call** (median, server + socket + bridge); 200 calls fired at once finish in about 25 ms. Audition's own script engine adds its time on top. To measure that on your machine, run `node server/audition-mcp.mjs doctor` while Audition is open.

## Requirements

- Adobe Audition **2019 (12.0) or newer**, on macOS or Windows
- For Claude: the **Claude desktop app**. Nothing else; it brings its own Node.js.
- For ChatGPT: the **ChatGPT desktop app** and **Node.js 18 or newer** ([nodejs.org](https://nodejs.org))

## Install

### 1. Get the files

Download this repository (green **Code** button, then **Download ZIP**, and unzip it), or clone it:

```bash
git clone https://github.com/hiadk/audition-mcp.git
cd audition-mcp
```

### 2. Connect your chat app

**Claude Desktop, the easy way.** Double-click `audition-mcp.mcpb` and choose **Install**. If double-clicking does nothing: in Claude open **Settings > Desktop app**, select **Manage** next to **Extensions**, then **Advanced settings > Install Extension...** and pick the file. Then ask Claude:

> Set up the Audition bridge.

Claude installs the panel for you (it will ask permission first).

**ChatGPT desktop app, or both apps at once.** Open a terminal in the unzipped folder and run:

```bash
node server/audition-mcp.mjs install --all
```

Use `--claude` or `--chatgpt` instead of `--all` to register only one. If you already installed the `.mcpb` in Claude, use `--chatgpt`, otherwise Claude ends up with the server twice. On macOS you can also double-click `install-mac.command`, on Windows `install-windows.bat`; they do the same and ask about each app. (If macOS refuses to open a downloaded `.command` file, use the terminal command above instead.)

The installer:

1. copies the server to `~/.audition-mcp/app` (so you can delete the download afterwards),
2. copies the bridge panel into your Adobe extensions folder and allows unsigned Adobe extensions for your user (see [Security](#security)),
3. adds an `audition` entry to Claude Desktop's config and/or to `~/.codex/config.toml`, which the ChatGPT desktop app, the Codex CLI and the Codex IDE extension share. A backup of each file is kept next to it.

Restart Claude / ChatGPT afterwards.

<details>
<summary>Adding it by hand instead</summary>

Claude Desktop, in `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`):

```json
{
  "mcpServers": {
    "audition": {
      "command": "node",
      "args": ["/full/path/to/audition-mcp/server/audition-mcp.mjs"]
    }
  }
}
```

ChatGPT desktop app: **Settings > MCP servers > Add server**, type **STDIO**, command `node /full/path/to/audition-mcp/server/audition-mcp.mjs`. Or in `~/.codex/config.toml`:

```toml
[mcp_servers.audition]
command = "node"
args = ["/full/path/to/audition-mcp/server/audition-mcp.mjs"]
startup_timeout_sec = 20
tool_timeout_sec = 180
```

If the app cannot find `node`, use its full path (`which node` on macOS, `where node` on Windows).

Panel only, without the installer:

```bash
# macOS
cp -R cep/com.auditionmcp.bridge ~/Library/Application\ Support/Adobe/CEP/extensions/
for v in 9 10 11 12 13 14 15 16; do defaults write com.adobe.CSXS.$v PlayerDebugMode 1; done
killall -u "$USER" cfprefsd
```

```bat
rem Windows
xcopy /e /i /y cep\com.auditionmcp.bridge "%APPDATA%\Adobe\CEP\extensions\com.auditionmcp.bridge"
for %v in (9 10 11 12 13 14 15 16) do reg add "HKCU\Software\Adobe\CSXS.%v" /v PlayerDebugMode /t REG_SZ /d 1 /f
```

</details>

### 3. Restart Audition

Quit and reopen Audition once. The bridge starts with Audition from then on. **Window > Extensions > Audition MCP** opens a small status panel: a green dot means ready, and it lists who is connected and what ran. The panel can stay closed.

### 4. Try it

Ask: **"Check the Audition status"**, then **"Run the Audition self test"**. Or from a terminal:

```bash
node ~/.audition-mcp/app/server/audition-mcp.mjs doctor
```

### ChatGPT on the web (optional)

ChatGPT in the browser can only reach servers on the internet, so a local server needs a tunnel. Whether your account can add custom MCP servers at all depends on your ChatGPT plan and workspace settings; see OpenAI's guide, [Add custom MCP server](https://developers.openai.com/api/docs/guides/custom-mcp-server). The desktop app is the simpler route.

Two ways, both ending at **chatgpt.com > Plugins > + > Add custom MCP server**:

- **OpenAI's Secure MCP Tunnel.** Install OpenAI's [tunnel-client](https://github.com/openai/tunnel-client), create a tunnel, and let it start this server as a local command: `node /full/path/to/server/audition-mcp.mjs`. In ChatGPT choose **Tunnel** under *Connection* and **No authentication**.
- **Your own HTTPS tunnel.** Start the HTTP transport with `node server/audition-mcp.mjs http` (it prints the address and a secret) and put a tunnel of your choice in front of `http://127.0.0.1:8787`. In ChatGPT enter the public address ending in `/mcp/<secret>` and choose **No authentication**; the secret in the address is the authentication. Anyone who has that address can control your Audition, so treat it like a password and stop the tunnel when you are done.

## Tools

Times are in seconds everywhere. A tool that takes longer than its time limit answers `status: "running"` with a `job_id` instead of failing; `audition_get_result` collects it.

| Tool | What it does |
| --- | --- |
| `audition_status` | Connection check and snapshot: version, front document, transport |
| `audition_setup` | Check, install or remove the bridge panel |
| `audition_self_test` | Which scripting features this Audition build has, plus timing |
| `audition_run_script` | Run ExtendScript in Audition, result as JSON |
| `audition_run_script_file` | Run a `.jsx` file |
| `audition_get_result` | Collect a call that is still running |
| `audition_batch` | Several tool calls in one request |
| `audition_api_reference` | Scripting guide and live class reference read from the application |
| `audition_inspect` | Properties, values and methods of any object, e.g. `app.activeDocument` |
| `audition_list_commands` | Search the menu / shortcut commands (several hundred, your Favorites included) |
| `audition_invoke_command` | Run menu commands, e.g. `EDIT_DELETE`, `FAVORITES_FADE_IN` |
| `audition_list_documents` / `audition_get_document` | Open documents; details, markers, tracks and clips |
| `audition_open_files` / `audition_save_document` / `audition_close_documents` / `audition_activate_document` | File handling; saving to a path writes the format of its extension |
| `audition_transport` | Play, stop, pause, record, loop, move the playhead |
| `audition_set_selection` | Select a time range for the next edit or effect |
| `audition_add_markers` | Add markers in bulk |
| `audition_edit_tracks` | Add, rename, mute, solo, arm, remove tracks |
| `audition_edit_clips` | Place files on tracks, move, select, remove clips |
| `audition_apply_favorites` | Apply Favorites (saved effect chains) |
| `audition_effects` | Read and edit an Effects Rack: insert effects, set parameters and presets |
| `audition_mixdown` | Mix a session down to a new file and save it |
| `audition_batch_process` | Open, process, save and close many files |
| `audition_wait_until` | Wait for playback to stop, for Audition to be idle, or for any condition |
| `audition_analyze_audio` | Peak, RMS, loudness (LUFS, EBU R 128), clipping, DC offset, silences, level envelope |

### Writing scripts

Audition's scripting language is ExtendScript, which is JavaScript as of ECMAScript 3: `var` only, no `JSON`, no arrow functions, no `Array.map`/`forEach`/`indexOf`. The value of the last expression (or a top-level `return`) comes back as JSON, and application objects are summarised. Positions inside Audition are in samples (`seconds = samples / doc.sampleRate`).

```js
var d = app.activeDocument;
({ name: d.displayName, seconds: d.duration / d.sampleRate, markers: d.markers.length })
```

Adobe publishes no reference for Audition scripting, and the interface differs between versions. That is why `audition_api_reference` and `audition_inspect` read it live from your copy.

## What Audition does not let scripts do

Worth knowing before you ask for the impossible:

- There is no access to the audio samples from a script, and effect dialogs cannot be filled in. Effects with specific settings go through **Favorites** (record one once in Audition: *Favorites > Start Recording Favorite*) or through the Effects Rack objects, on builds that expose them.
- Menu commands that open a dialog (New Multitrack Session, Save As and so on) still open it and wait for you at the computer.
- Saving relies on Audition choosing the format from the file extension, with its current settings for that format. WAV is the safe choice; other formats have not been verified by this project yet.
- `audition_analyze_audio` reads WAV files. For an open document of any format it exports a temporary WAV copy first.

## Troubleshooting

Start with `node ~/.audition-mcp/app/server/audition-mcp.mjs doctor`. It checks every link in the chain and says what is missing.

| Symptom | What to do |
| --- | --- |
| "Adobe Audition is not reachable" | Audition is not running, or it has not been restarted since the panel was installed. |
| No **Audition MCP** under *Window > Extensions* | Unsigned extensions are not allowed yet. Run the installer again, then restart Audition. On macOS, logging out and in again also clears the preferences cache. Adobe's log is `~/Library/Logs/CSXS/CEP*-AUDT.log` (Windows: `%TEMP%`). |
| Panel shows "Running in this panel - keep it open" | The background service did not start by itself on your version. It works, as long as the panel stays open (dock it and it opens with Audition). |
| A call answers `status: "running"` and never finishes | A dialog is open in Audition and waiting for you. |
| "could not prove it is this user's Audition bridge" | The secret file `~/.audition-mcp/token` changed while Audition was open. Restart Audition. |
| Tools are missing in Claude | *Settings > Desktop app > Extensions > Manage* lists the local servers and their state; logs are in `~/Library/Logs/Claude` (Windows: `%LOCALAPPDATA%\Claude\logs`), file `mcp-server-*.log`. |
| Port conflict | The bridge uses the first free port from 47821 to 47825. To move it, put `{ "port": 50000 }` in `~/.audition-mcp/config.json` and restart Audition and the chat app. |

Set `AUDITION_MCP_DEBUG=1` in the server's environment for a log of every call on stderr.

## Security

- The panel listens on `127.0.0.1` only. Server and panel prove to each other that they know a secret stored in `~/.audition-mcp/token` (readable by your user only); the secret itself never crosses the socket. Nothing runs without it, so a web page that pokes at the port gets nowhere.
- Scripts run with Audition's own rights, which include reading and writing files. Your chat app asks before it runs a tool; read-only tools are marked as such.
- Adobe applications only load unsigned extensions when the per-user flag `PlayerDebugMode` is set. The installer sets it, which is the standard way to use extensions that are not distributed through Adobe. It applies to every unsigned extension in your own extensions folder. `uninstall --reset-debug-mode` switches it off again.
- The HTTP transport is off unless you start it, requires a secret, and refuses requests coming from browser pages.

## Uninstall

```bash
node ~/.audition-mcp/app/server/audition-mcp.mjs uninstall          # panel, app copy, registrations
node ~/.audition-mcp/app/server/audition-mcp.mjs uninstall --purge  # also the data folder ~/.audition-mcp
```

If you installed the `.mcpb` in Claude Desktop, also remove it there: *Settings > Desktop app*, **Manage** next to **Extensions**.

## Development and testing

```bash
npm install        # test-only dependencies; the server itself needs none
npm test           # 35 tests
npm run build      # rebuilds audition-mcp.mcpb
npm run simulate   # a stand-in for Audition, to try the server without the real application
```

The tests drive the real server, the real bridge core and the real helper library through the official MCP SDK client, over stdio and over HTTP. Audition itself is replaced by a simulation (`test/mock-dom.js`): a script engine stripped down to ECMAScript 3, with the classes, members and commands of Adobe's published scripting dictionary. That catches protocol errors, modern JavaScript slipping into the ExtendScript library, and logic errors. It cannot tell whether the real application behaves as the dictionary says. Loudness measurement is checked against reference signals and against ffmpeg's EBU R 128 meter (within 0.05 LU).

Layout:

```
server/audition-mcp.mjs    entry point: stdio and HTTP transports, install, doctor
server/tools.mjs           the tools
server/bridge-client.mjs   connection to the panel, long-running jobs
server/host-lib.jsx        helper library that runs inside Audition (ECMAScript 3)
server/analyze.mjs         audio measurement
server/setup.mjs           installer logic
cep/com.auditionmcp.bridge the panel (CEP extension)
test/                      simulated Audition and the test suite
```

## Credits and license

Made by Claude (Anthropic's AI model). Facts about Audition's scripting interface come from Adobe's public [CEP samples](https://github.com/Adobe-CEP/Samples/tree/master/Audition) and [CEP documentation](https://github.com/Adobe-CEP/CEP-Resources); the tests use the community [types-for-adobe](https://github.com/docsforadobe/types-for-adobe) definitions for the command list (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

Released under the [MIT license](LICENSE).
