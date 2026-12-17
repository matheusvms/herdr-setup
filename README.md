# Herdr setup for Mac

Install the reference desktop on Apple silicon from a native Terminal. Git and Apple's Command Line Tools are required for cloning. If macOS asks to install the developer tools, finish that step and rerun.

```sh
git clone https://github.com/Vandermode/herdr-setup.git
cd herdr-setup
./install-macos.sh
```

You can use the GitHub CLI (`gh repo clone Vandermode/herdr-setup`) or SSH to clone the repository if preferred. Run the script again to resume an interrupted setup. It installs missing binaries under your user account, opens Herdr, and activates the pinned `main-powr` layout with Switchr, Browsr, Spacr, Reader/Files and the native Remote Control client. It also installs missing local Codex, Claude Code, Antigravity, Grok Build and GitHub CLI executables. Existing programs on PATH take precedence. Add `export PATH="$HOME/.local/bin:$PATH"` to your login shell if you want these commands in Terminal.

Open **Powr Pack → Switchr** to sign in to your Mac-local accounts. Open **Open Remote Workspace → Pair from Clipboard** to enroll this Mac with an existing share. Server accounts remain on their host. Windows-only Frieren layouts and session importers are outside this active Mac profile.

The installer also enables native Mac notifications when local or connected remote agents need input or finish. Allow **terminal-notifier** when macOS first asks. Click the banner to return to Herdr. On an existing Mac, run `git pull --ff-only` followed by `./install-macos.sh` from this checkout.

The [recipe](RECIPE.md) documents the components, manual installation and device pairing. [versions.json](versions.json) pins the sources and download digests. Keep sign-in tokens, private keys, workspace data and device invitations on their respective machines.

## Right-side file previews

The Apple silicon installer includes the Reader preview mods and compiles the local PDF renderer with Swift. A normal click stays in Codex. **Command-click** a supported terminal file link to open it directly in Reader. To transfer a file from the Codex sidebar, click **Preview** in the pane header. Only that explicit action uses the English file-panel prompts in Codex CLI 0.177.1 to request the path and hide the sidebar.

**Open locally** opens local originals or independent copies of remote files (up to 100 MiB) with the default Mac application. Local edits to copies do not sync back. Remote PDF previews require Python 3 and Poppler (pdfinfo and pdftoppm) on the host. See [Reader](https://github.com/Vandermode/herdr-reader) for supported formats.

For native hover highlighting, install Rust 1.95.0 and Zig 0.16.0 and run the following in this checkout.

```sh
./install-macos.sh --build-preview
```

Quit Herdr and open **Herdr Preview** from the user Applications folder. The [pinned desktop fork](https://github.com/Vandermode/herdr-app/tree/feature/link-hover) shares your existing core and configuration. It is locally signed and does not install official desktop updates. The original Herdr.app stays available. Without the build option, the profile uses the existing desktop or installs official 0.1.21 on a fresh Mac. Upgrade older desktops to at least 0.1.21 before using terminal link handlers.

The [100 MiB upload fork](https://github.com/Vandermode/herdr-core/tree/feature/stream-100mib) is maintained separately. This installer preserves an existing hc installation and uses the official package when hc is absent.

## Viewr: images, PDFs and HTML from agent terminals

[mods/viewr](mods/viewr) adds a Command-click handler that runs before `file-preview`.

- **Images and PDFs** open in a Viewr pane to the right of the terminal. macOS draws them with PDFKit and ImageIO, so remote hosts need no extra tools. The pane reloads when the file changes.
- **HTML pages** open in the default web browser. Pages on a remote machine are copied first, together with the images, styles and scripts they link to.
- **Code and text files** such as `train.py:120`, `run.sh` or `config.yaml` open read-only in a [Code](mods/code) pane with syntax colors and line numbers. The pane scrolls to the cited line or range (`:120-135`, `#L120-L135`), and a strip under its toolbar repeats the marked line. It follows the file while an agent edits it. Logs (`.out`, `.err`, `.log`) stay at their end, like `tail -f`. Large files show their first 1 MB, and logs show their last 256 KB.
- **Markdown** opens rendered in a Reader pane, with equations and diagrams, and reloads as an agent writes it.
- Codex's `vscode://file/…` citation links are treated like plain paths.
- Paths that an agent wraps onto two lines are joined before opening.
- A short relative path that doesn't exist where the terminal is gets searched for in that folder's subfolders.

Remote images, PDFs and pages are copied over `hc exec` into `data/viewr/` under the Herdr home. Code and Markdown on a remote machine are read there, and nothing is uploaded anywhere else. The Swift renderer compiles on first use. When the layout's `file-preview` handler claims a file type in its own patterns, Viewr leaves that type to it. Every other link passes through to the next handler. To turn Viewr off, remove `"viewr"` from `link_handlers` in the layout.

## Dictate: talk to your agents

[mods/dictate](mods/dictate) adds voice dictation to any terminal, including agents on remote machines.

1. Click into an agent and press **Command-Shift-M**. A small Listening window opens.
2. Speak in any language Whisper knows. Whisper detects the language for each recording.
3. Press **Command-Shift-M** again or **Enter**. The text is pasted into the agent's input without pressing Enter, so you can read it before sending. **Esc** cancels.

Speech is transcribed on the Mac with [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and the large-v3-turbo model, which takes about two seconds for a sentence. Nothing is uploaded, and each recording is deleted once it is transcribed. Pasting goes through the clipboard, and the previous clipboard text is restored afterwards.

The 574 MB model isn't part of the main install. Run this once:

```sh
~/.config/herdr-app/mods/dictate/setup.sh
```

The script installs ffmpeg and whisper-cpp with Homebrew, downloads the model and checks its SHA-256, and creates `data/dictate/words.txt` under the Herdr home. Allow the microphone for Herdr the first time macOS asks.

In `words.txt`, plain lines are names and jargon Whisper should expect. A line like `her door => Herdr` always replaces the left side with the right. The installer binds Command-Shift-M only if that key is still free in `keys.json`.

## Jobs: SLURM jobs in the sidebar

[mods/jobs](mods/jobs) lists your SLURM jobs from every connected machine that has `squeue`, below Agents in the sidebar.

- Running jobs show how long they have run. Waiting jobs show SLURM's reason, such as Priority or Resources. The list refreshes every minute, and ↻ refreshes it now.
- When a job leaves the queue, a notification says how it ended, using `sacct`: finished, failed, out of time or memory, or cancelled. It includes the runtime, the exit code and the last line of the job's log. Click the notification to open the log.
- Click a job to open its log beside the terminal. The log view follows the end while the job runs. Interactive jobs have no log.
- Jobs that end while Herdr is closed are reported the next time it opens.
- **Command-Shift-J** hides or shows the list. The installer binds it only if the key is still free.

Nothing is installed on the remote machines. The list runs `squeue`, `sacct` and `tail` there over `hc exec`, and machines without SLURM are left out.

## Transfers: download from a cluster

[mods/transfers](mods/transfers) downloads a file or a whole folder from a connected machine to this Mac.

- **Command-click** a path in a remote terminal that no viewer opens, such as a data file, an archive or a folder. A long path that the agent wrapped onto two or three lines works too: the pieces are joined and checked on the machine. The **Download** button in Code and Viewr panes, **Download from a cluster…** in the palette, and **+** in the sidebar's Transfers list open the same dialog.
- The dialog browses the folder on that machine. Select a file to download it, or download the folder on show. Files go to `~/Downloads` unless you choose another folder, which is remembered.
- The Transfers list appears in the sidebar while downloads exist. It shows progress, speed and the time left. Downloads continue after the dialog or Herdr closes.
- × stops a download and **Resume** continues where it stopped. An unfinished file waits in a hidden `.rsync-partial` folder and only gets its name once complete.
- A notification and a sound report when each download ends. **Show** reveals it in Finder.

Downloads use rsync over ssh with the machine's address from `hc machine ls`. The Mac needs to log in to the machine without a password prompt, for example with an SSH key. The dialog checks free space before it starts. Nothing is installed on the remote machine.

## Sections: show or hide sidebar lists

[mods/sections](mods/sections) adds a row of buttons at the top of the sidebar: **Spaces**, **Agents**, **Jobs** and **Transfers**. Click one to hide or show that list, and the others grow to fill the space. A hidden list's button is outlined, and Herdr remembers the choice. While downloads run, the Transfers button shows how many.
