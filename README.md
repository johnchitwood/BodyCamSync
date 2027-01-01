# BodyCamSync

Play body-camera and in-car video from one incident together, lined up by their audio.
Click a camera to switch the view and the sound; grid and single-view layouts; frame stepping.

## Run

    open dist/mac-arm64/BodyCamSync.app       # packaged app
    npm start                                  # from source (needs npm install)
    npm run pack                               # rebuild the .app into dist/

## How it works

- **Original files are never written to.** They are opened read-only. Everything the app makes
  (audio copies, local video copies, sync results, fingerprints) lives in
  `~/Library/Application Support/BodyCamSync/projects/<id>/`.
- **Sync**: each camera's audio is cross-correlated against the others (GCC-PHAT, `src/main/dsp.js`):
  a whole-recording search at 1 kHz (repeated at 4 kHz if that gives no clear match), then measured at full
  16 kHz at ~36 points across the recording; offsets are solved as a graph, with a cross-check
  between independent matches. Several camera pairs are matched at once (up to 8, limited by processor cores
  and free memory). Manual nudges (1 ms / 10 ms / 1 frame) are saved per camera.
- **Playback** (`src/renderer/engine.js`): one master clock; every camera's audio runs continuously
  and only the active one is audible, so switching is a short crossfade, never a seek.
- **Local copies**: 720p, 15-frame-GOP copies are built in the background (max 2 at once) and swapped in
  while playing. Seeks drop from ~200 ms (worst >1 s) on a network drive to ~10 ms. With an NVIDIA card the
  frames stay on the card from decoding through resizing to encoding.
- **One read per original** (`src/main/staging.js`): when a local copy will be made, each original is copied to a
  temporary file on this computer while its audio is prepared, and its SHA-256 fingerprint is taken from that same
  read. The audio and the local copy are made from the temporary file, which is deleted when the copy is done (or
  within a minute if no copy is made). `BCS_NO_STAGING=1` turns this off.
- **Fingerprints**: Advanced → Files: SHA-256 of every original, stored with size and modified time.

## Transcript, speakers, and editing

- Transcripts: local whisper.cpp (`resources/mac/whisper-cli` on Mac, `resources/win/whisper-cli-gpu.exe` / `whisper-cli.exe` on Windows) with `ggml-large-v3-turbo-q5_0` + silero VAD. Runs on the graphics card (Metal on Mac, Vulkan on Windows) and falls back to the processor if the card can't be used. The progress line shows which one is in use.
- After an import, transcripts and speaker identification start by themselves if their models have been downloaded
  ("Start automatically after import" in the Transcript tab turns this off for every case). They run side by side when
  transcription uses the graphics card, and one after the other when it uses the processor. Several recordings are
  identified at once, as many as the processor and memory allow (`plan` in `src/main/speakers.js`). Work for one case
  goes on while another is open, and one case is done at a time (`src/main/caseQueue.js`). Closing the app stops it; it
  goes on when the case is next opened, unless it was stopped with the Stop button.
- Overrides (environment variables): `BCS_NO_GPU=1` transcribes on the processor only; `BCS_NO_HWACCEL=1` decodes video in software when making local copies.
- Progress (`src/renderer/progress.js`): every long job shows percent complete, elapsed time and an estimate of the time
  left, from the speed measured so far. Opening a folder also remembers how fast each step ran on this computer, to
  start the next folder's estimate from real speeds.
- Speakers: sherpa-onnx (pyannote segmentation + wespeaker embeddings, threshold 0.4, biased toward
  splitting a voice rather than merging two people). Runs in a child process (`src/main/diarWorker.js`).
  `src/main/diarize.js` does the grouping and timeline steps itself, because the library's own need about 16 GB for an hour of noisy audio.
  If the process dies or stops making progress, that is shown as an error.
  Voices under 25 s of speech are grouped as "Other voices". Detected voices are suggestions, not identifications.
- Editing is an overlay: `review.json` per case holds people, voice-to-person assignments, line edits
  (text, speaker, split, delete) and a history. The machine transcript is never modified; every edited line
  can be reverted, and Undo (⌘Z) steps back through changes, including bulk ones.
- Matching voices across cameras: when the same words are heard on two cameras at the same moment
  (using the sync), the voice that said them on each camera is probably the same person. The People panel lists
  these pairs with the evidence (lines heard together), flags voices that look like a mix of people, and applies a
  match only when you confirm it. Nothing is merged automatically; matches undo as one step.
- ⌘-click / Shift-click lines to select several, then reassign or delete them together.
- Live captions (Advanced → Playback, the CC button, or C): the line being spoken is shown over the picture with who said it,
  for the audible camera or every camera. Captions are an on-screen layer only; nothing is burned into a video or written
  to any file. They follow the transcript as edited, each camera shows only what its own microphone heard, and timing is
  per transcript line (about a second). A name appears only after a reviewer assigns the voice to a person; machine-grouped
  voices show as "Speaker N" marked UNCONFIRMED.
- Languages: each microphone can be transcribed in its own language (Transcript tab → Options → Language), or detected automatically
  (one language per recording). Each language keeps its own transcript and corrections. The model writes down the language
  spoken; it does not translate, and it has no Hmong, Karen or Oromo.
- Word export: the whole transcript, or selected lines with `page:line` cites. Deleted lines have no line number, so showing
  them does not change any cite.
- Export (`.txt`) lists speakers and ends with the original machine text of every edited line.
- Report check (Report tab): add a police report (PDF, Word, Markdown, text or pasted text) and each statement appears beside
  the transcript moments that may bear on it. `src/main/report.js` reads the file on this computer and splits it into
  statements with page cites; `src/renderer/reportMatch.js` ranks moments by shared words, quotations and common police
  topics (Miranda, consent, field sobriety tests and so on) and shows why each was picked. Supported, Contradicted and Not
  shown are always the reviewer's marks; nothing is marked automatically. Statements, marks, notes and attached moments are
  kept in `reports.json` per case, with the previous save as `reports.json.bak`. The Word export lists the statements in view.
  Matching compares words, so silent events (driving, balance, appearance) have to be found by watching. Scanned PDFs need
  text recognition first; pages with no text are listed as a warning. `node scripts/test-report.js` checks all of this.
- Models and caches: `~/Library/Application Support/BodyCamSync/models/` and `.../projects/<id>/` (Windows:
  `%APPDATA%\BodyCamSync\...`).
- Model downloads (`src/main/download.js`) trust the same certificate authorities, and use the same proxy, as the computer
  itself, so they work on an office network, VPN or antivirus that inspects secure traffic with its own certificate, once
  this computer trusts that certificate. Certificate checking is never skipped, and every file must match a fixed SHA-256.

## Finding people and objects

- Find tab → "Look through the video" (`src/main/vision.js`, run in a child process, `visionWorker.js`). Each camera's
  original is read once, 5 pictures per second on the graphics card (DirectML on Windows, CoreML on Mac) or 3 on the
  processor if the card can't be used. Results and small face pictures are kept in the case's app folder; no video, picture
  or face data is sent anywhere.
- Objects: people, vehicles, bags, bottles, knives, phones, dogs and a few more. There is no category for firearms,
  Tasers, badges, drugs or paperwork. Things are joined from picture to picture into appearances, allowing for the
  camera's own movement.
- Faces: click a face in the video or in the tab and name it. The app compares that face with every other face **in this
  case only** and asks about each possible match. A name is applied only when the reviewer says yes; suggestions are
  measured only against confirmed faces, and two faces in one picture are never suggested as the same person. When a named
  person turns away, the name stays with their body as a dashed box with a question mark.
- Names are shared with the transcript's people. Decisions are saved in `review.json` under `faces`.
- Models, downloaded once (176 MB) and checked against a fixed SHA-256: YOLOX m and s (Apache-2.0), YuNet (MIT), SFace
  (Apache-2.0). Many better-known face models are licensed for research only and are not used. Runtime: ONNX Runtime (MIT).
- Results are leads for a person to check, not identifications. Accuracy on real body camera footage has not been measured.

## Opening, storage, and layout

- Open a whole folder, or just some files: "choose individual files", drop several files on the front screen,
  or File → Open Files… (⇧⌘O). A hand-picked set is its own case, remembered in Recent.
- Add videos to an open case with "Add videos…" (title bar, or Advanced → Cameras), File → "Add Videos to This Case…", or by dropping
  files or a folder on the window. They can come from any folder, and are remembered in the case's `added` list. Cameras already in the case keep their letters, angles,
  sound source and positions; only the new cameras are compared with the rest. If a new one starts earliest, elapsed times
  shift and notes move with their cameras. Advanced → Files → "Remove from case…" takes an added video out
  again. Cancel stops the adding and leaves the case as it was.
- Front screen → "Free up space…": per case, remove local video copies and/or prepared audio (audio is re-made the
  next time the case is opened). Originals, transcripts, speaker names and edits are never removed.
- Drag the bar above the timeline to resize it (double-click: fit every camera). With many cameras the lanes scroll
  with the mouse wheel; Shift+wheel pans time. Files that don't follow a known naming pattern get short labels made
  from what differs between them.

## Notes, exhibits, and checks

- **Bookmarks and notes** (Notes tab, or M) are tied to a camera and a moment in its file, so a later sync adjustment does not
  move them. They export to Word as attorney work product and are never put into a clip, a still or its record.
- **Time of day** shows beside elapsed time only after the reviewer confirms it at a known moment. File names are offered as a
  starting value (good to the minute). Exports state where the time came from. It does not adjust for a daylight-saving change
  in the middle of a recording.
- **Clips and stills** (I and O set the start and end) are always made from the original file, not a local copy. "Exact" re-encodes
  so both ends are precise and can add a caption strip below the picture; "Unaltered copy" copies the data without re-encoding
  and starts at the keyframe before the chosen point. A record beside each one lists the source, times, method and
  fingerprints. Clips can't be saved over an original or into the case's video folder.
- **Re-check** (Advanced → Files) reads every original again and compares it with the first fingerprint recorded. The first one is never
  replaced, so a changed file is reported every time. The result can be saved as a Word report.
- **Search all cases** (front screen, or File menu) covers transcripts as corrected, speaker names, officers, file names and bookmarks.
- All of this is stored per case in `casework.json`, beside `review.json`.

## Keeping work safe

- A case is stored by its folder path. If the folder is moved, renamed or copied, the app recognises the videos by name and
  size and offers to bring the work along; Recent → "Locate…" does the same by hand (`src/main/relink.js`).
- File → "Back Up This Case's Work…" saves transcripts, corrections, names and sync adjustments (no video) in one file;
  "Restore Work from a Backup…" loads it into the open case. Dated copies of the corrections are also kept in the case's
  `backups` folder, and a damaged `review.json` falls back to the newest good copy.
- Anything in the folder that could not be opened is listed under Advanced → Files, with any sound track the app can't read, and counted in the title bar.
- Transcript lines that look like noise (stock phrases, one line repeated) are shown marked "Check audio", not removed.
- `npm test` checks all of this.

## Playback audio

- Sync, transcripts and speaker detection use a 16 kHz analysis copy of each audio track (`s*.wav`).
- What you hear is `p*.m4a` when possible: the camera's ORIGINAL AAC track copied out of the video unchanged
  (about 15 MB per 40 minutes). A copy is used only if it is verified to line up with the analysis audio along the
  whole recording (equal length within 3 ms, loud stretches matching within 1 ms). Some cameras' audio clocks run a
  few ppm off their video timestamps (a car mic drifted 12 ms over 38 minutes), so those tracks keep a lossless
  16-bit FLAC copy (`p*.flac`) instead.
- Front screen → Free up space → "Shrink audio copies" converts older cases the same way, verifying every track
  before removing its larger lossless copy.

## Keys

Space play/pause · ← → one frame · ⇧← ⇧→ one second · J / L ten seconds · 1-9 switch camera · G grid/single · C captions · M bookmark · I / O clip start and end · Ctrl+Shift+F search all cases

While correcting a transcript line: Ctrl/⌘+J hears the line again · Ctrl/⌘+K play/pause.

Tab moves between buttons and fields, and Space then presses the one in focus. After a mouse click the keys above keep
working. Help → "Keyboard Shortcuts" shows this list in the app.

## Panels

The tabs beside the video are Transcript, Report, Notes and Find. Everything else is in the Advanced menu at the right of the
tabs: Gaps, Moments, Timer and Listening under Analysis, and Cameras, Sync, Playback and Files under Case setup.
Rules every panel follows:

- Panels are redrawn whole, so anything being typed is kept outside the page. A bookmark's words are saved as they are typed.
  A transcript correction waits, unsaved, in its line until Save or Cancel, including while another tab or case is open. It
  is not kept if the app is closed.
- Removing a person, a match suggestion, a bookmark, a timer event or the time of day happens at once and can be undone with
  Undo (Ctrl+Z or ⌘Z) from any tab, one step at a time, until another case is opened or the app is closed
  (`src/renderer/undo.js`). The Undo button in a notice is only a shortcut to it. Adding something is not in the list, so
  Undo never takes away a note. Transcript corrections also stay in Edit history, and can be undone there on a later day.
- Every command is in the menus (`src/main/menus.js`): the menu bar on a Mac, the title bar on Windows. Add new ones there too.
- Text size (View menu) enlarges the whole window, from 80% to 200%, and is remembered. Check new layouts at 200%.
- Notices stack; one never replaces another with different words. Whatever they report is also listed in Advanced → Files.
- One case is opened at a time, and one transcribed; another waits its turn. Progress carries the case it belongs to and is ignored by any other.
- Opening can be cancelled. New sound files are made aside and swapped in only when whole (`scripts/test-opening.js`).
- "All cases" leaves the open case and returns to the start screen.

## Layout

    src/main      main process: scanning, grouping, audio extraction, sync, proxies, fingerprints
    src/preload   safe bridge to the renderer
    src/renderer  UI: engine (playback), timeline, app (views/panels)
    scripts       make-icon.js

## Analysis (Advanced menu)

What you enter here (timed events, confirmed or dismissed moments) is kept in `findings.json` for the case. The file is
created only when you enter something. "Save analysis…" writes the timer events, confirmed moments and gaps to a text file.

- **Gaps** (`src/shared/gaps.js`, `soundCheck` in `src/main/findings.js`): cameras that start late, stop early or were stopped
  and restarted (5 s or more), and sound tracks that go silent for 2 s or more. "No sound" means the samples are
  essentially zero; "Almost no sound" means nearly zero on a track that is normally much louder. Each entry says which
  other cameras were recording, and with sound. On the timeline the sound wave gives way to a dotted line. The app cannot tell why a track is silent.
- **Moments** (`src/shared/keymoments.js`): phrase rules run over the transcript, including your corrections, for Miranda
  warnings, invoking a right, consent requests, arrest and free-to-leave talk, commands, and sobriety or breath tests. English only. These
  are suggestions to confirm or dismiss; a phrase the transcript missed will not appear.
- **Timer**: mark events on the video and read the time between any two. Events are stored as a camera plus its own file time, so
  they follow later sync adjustments. Times taken from the transcript are shown as "about".
- **Listening** (`src/main/listening.js`, `denoise.js`): makes a filtered copy of a camera's sound with steady noise turned
  down by at most about 18 dB. It has the same length and timing as the original sound. It is never used for sync or transcripts, a case always
  opens on the original sound, and each picture says "Filtered sound" while a copy is playing.

`node scripts/check-analysis.js` checks this logic (it is part of `npm run smoke`).

## Design

Black and white, light gray around the pictures. Black means "now" or "chosen": the clock, the line being spoken, the selected
item. Yellow (`#ffd21f`) is used only for moments the reviewer marked and the button that marks them; the same number appears in
Notes, in the transcript and on the timeline. Timer events have outlined numbers so the two are never confused. The clock shows the
time of day once it is set for a case, and elapsed time until then.

Type is Archivo, bundled in `src/renderer/fonts/` (the app never loads anything from the internet). No text is smaller than 14 px
except captions in small pictures. Corners are square, and rows are divided by thin rules rather than boxed.

On screen a camera goes by its name. In saved documents it also has a letter (A, B, C…); Advanced → Cameras shows which is which.
Transcript pages are marked in the list, each line's page and line number shows when you point at its time, and exports cite
`page:line`.

## Windows

**Download (newest release):**
- Portable zip, no install: https://github.com/johnchitwood/BodyCamSync/releases/latest/download/BodyCamSync-Windows-x64.zip
- Installer: https://github.com/johnchitwood/BodyCamSync/releases/latest/download/BodyCamSync-Windows-x64-Setup.exe

These links always point at the newest release. To publish a new one, push a version tag (for example
`git tag v0.2.0 && git push origin v0.2.0`); the workflow below builds it and attaches both files to a public
GitHub Release.

The app is cross-platform (Electron). Windows builds are made by GitHub Actions on a Windows machine, not on a Mac:
Actions tab → "Build Windows app" → Run workflow. It compiles the speech engine (whisper.cpp) from source, runs
`npm run smoke`, then saves an installer and a portable zip as an artifact (visible only to signed-in repo users, kept 90 days); a tag push also publishes them as a release. Builds are unsigned, so
Windows SmartScreen will warn on first run ("More info" → "Run anyway").

Differences from the Mac build:
- Two speech engines ship: `whisper-cli-gpu.exe` runs on the graphics card through Vulkan (NVIDIA, AMD or Intel; the
  card's normal driver provides Vulkan), and `whisper-cli.exe` runs on the processor (AVX2). The graphics-card engine is
  tried first; if it can't start or fails (no driver, old driver, out of video memory), that file is redone on the
  processor and the processor is used for the rest of the session. The time estimate shown is a rough guess.
- Local video copies decode the original on the graphics card (`-hwaccel auto`) and use the NVIDIA/Intel/AMD hardware
  encoder when a quick test encode succeeds. With an NVIDIA card, NVIDIA's own decoder (NVDEC) is asked for first. If a step
  fails on a file, it is retried with the next option: other GPU decoding, software decoding, then
  software x264.
- The window buttons sit at the top right; shortcuts use Ctrl instead of ⌘.

Test version: run the build workflow by hand with `test_version` ticked (or `npm run dist:win:test`) to get "BodyCamSync
Test"; set `platform` to `mac` (or `npm run dist:mac:test`) for an Apple silicon Mac, or to
`mac-from-linux` when GitHub has no Mac free (that build is never started before you get it, and needs macOS 27). It installs beside the regular app, keeps its data in `%APPDATA%\BodyCamSync Test`
(Mac: `~/Library/Application Support/BodyCamSync Test`), never updates itself and is never
published. File → Copy Cases from the Installed App… copies saved cases into it; the installed app's files are only read
(`src/main/testBuild.js`).

`npm run smoke` checks the report code, ffmpeg, the sync engine (finds a known offset to the millisecond), the speech engine, the
speaker-detection library and people-and-object tracking (with `BCS_SMOKE_MODELS=1`, the models too) on whichever platform it runs on.
