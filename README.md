# Server Uploader

Desktop app built with Electron to upload files and folders to remote servers over SSH and `rsync`.

It is designed as a practical local utility for people who want a simple UI for recurring uploads without hardcoding server paths into the app itself.

## Features

- Browse server folders and drop files or folders to upload them there
- List with name, date, size and kind, sortable by any column
- Rename, move and delete on the server; renaming and moving can be undone and never replace anything
- Download files and folders, keeping what is already on the Mac
- Settings to add servers by hand, from a `config.json` or from `~/.ssh/config`, with a connection test
- Multiple SSH profiles, each with its own folders in the sidebar
- Warning before anything on the server is replaced
- Parallel uploads with a queue, progress, stop and retry
- Connection errors explained, with the next step to fix them
- Activity panel, shown or hidden at will, with every action in real time and an optional live log
- Resizable sidebar, columns and activity panel
- History of transfers and server changes stored locally
- Catalan, Spanish and English; light and dark appearance

## Requirements

- Node.js 18+
- `ssh` installed on the local machine
- `rsync` installed on the local machine
- The server's host key already in `known_hosts` (connect once with `ssh` from a terminal); unknown hosts are rejected
- macOS for uploads: the app uses the system `/usr/bin/ssh` and `/usr/bin/rsync`, so Windows is not supported
- Local config file at `~/.config/server_uploader/config.json`

## Install

```bash
npm install
npm start
```

## Configuration

Add your servers in Settings. They can also be written by hand: copy the example config and adapt it.

```bash
mkdir -p ~/.config/server_uploader
cp config.example.json ~/.config/server_uploader/config.json
```

The app reads configuration from:

```text
~/.config/server_uploader/config.json
```

## Example config

```json
{
  "version": 1,
  "defaultProfile": "production",
  "remoteRoots": ["/srv/www", "/var/www"],
  "remoteDirDefault": "/srv/www/uploads",
  "profiles": {
    "production": {
      "type": "ssh",
      "host": "your-server.example.com",
      "port": 22,
      "user": "deploy",
      "identityFile": "~/.ssh/id_ed25519",
      "knownHosts": "~/.ssh/known_hosts",
      "remoteRoots": ["/srv/www", "/var/www"],
      "remoteDirDefault": "/srv/www/uploads"
    },
    "staging": {
      "type": "ssh",
      "host": "staging.example.com",
      "port": 22,
      "user": "deploy",
      "identityFile": "~/.ssh/id_ed25519",
      "knownHosts": "~/.ssh/known_hosts",
      "remoteRoots": ["/srv/staging", "/var/www/staging"],
      "remoteDirDefault": "/srv/staging/uploads"
    }
  }
}
```

Importing a `config.json` adds its servers to the current ones. The previous file is kept as `config.json.backup`.

## Config fields

- `defaultProfile`: profile loaded on startup
- `remoteRoots`: global fallback base directories
- `remoteDirDefault`: optional default remote path
- `profiles`: named SSH profiles

Per profile:

- `host`: server hostname or IP
- `port`: SSH port
- `user`: SSH user
- `identityFile`: local private key path
- `knownHosts`: optional known hosts path
- `remoteRoots`: folders shown in the sidebar for that profile
- `remoteDirDefault`: optional folder to open when the app starts. Without it: the last one used, the first in the sidebar or the user's home on the server

## Usage

1. Choose a server. The app connects and opens the last folder you used.
2. Open the destination folder, type its path, or create a new one.
3. Drop files and folders on the window, or pick them with the yellow button.
4. Select entries to download, rename, move or delete them, with the buttons, the right click or the keyboard.

Keyboard, as in the Finder: Return renames, ⌘↓ opens, ⌘↑ goes up, ⌘[ and ⌘] go back and forward, ⌘A selects all, ⌘⌫ deletes and ⌘R refreshes.

The button next to each server connects or disconnects it. Each operation opens its own SSH connection; disconnecting stops the running transfers and the app does not contact that server again until you connect it.

Deleting is permanent: there is no trash on the server. Nothing is renamed, moved or deleted inside system folders such as `/etc` or `/usr`. Hidden files are not shown.

## Notes

- The repo does not include real server credentials.
- All server-specific paths should live in local config, not in the codebase.
- `config.json` is intentionally ignored by Git.
- The current UI follows the shared brand direction used across related local tools.

## License

The League Spartan font in `fonts/` is licensed under the SIL Open Font License (`fonts/OFL.txt`).

MIT
