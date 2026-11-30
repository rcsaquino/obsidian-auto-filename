# Auto Filename

Auto Filename renames notes in Obsidian using the first x characters of each note. You choose which folders it watches and how many characters to use.

## Demo

![Demo](https://raw.githubusercontent.com/rcsaquino/obsidian-auto-filename/main/assets/demo.gif)

## How to use

1. Install Auto Filename from Obsidian's community plugins.
2. Configure the settings.

### Settings

- Include
    - Folders where Auto Filename renames notes. Separate entries with a new line. The paths are case sensitive.
    - Supports `**` for all folders and `folder/**` for recursive matching.
    - Default: none
    - Examples:
        - `**` renames notes in the entire vault.
        - `My Folder` renames notes in that folder only.
        - `Notes/**` renames notes in `Notes` and its subfolders.
        - `/` renames notes in the vault root.
- Use the header as filename
    - Uses the header as the filename when the note starts with an H1.
    - Default: on
- Only use the first line
    - Ignores lines after the first when building the filename.
    - Default: off
- Hide inline title for target folder
    - Overrides "Editor > Display > Inline title" for notes in the target folders.
    - Requires "Inline title" to be enabled in Editor settings.
    - When on, new notes skip the title and put the cursor in the note body.
    - Default: on
- YAML support
    - Skips YAML frontmatter when building the filename.
    - Default: on
- Include Emojis
    - Keeps or removes emojis in the filename.
    - Default: on
- Character count
    - Accepts a number from 10 to 100.
    - Uses the first x characters of the note as the filename.
    - Default: 50
- Check interval
    - Delay in milliseconds before Auto Filename renames a note while you edit. Increase this value if renaming causes performance problems.
    - Default: 500
- Illegal character replacement
    - Accepts text.
    - Replaces illegal filename characters (`\ / : * ? " < > | # ^ [ ]`) with this text. The default is a space, so `3/7/9` becomes `3 7 9`. Leave it empty to delete the characters.
    - Default: a space
- Ignore individual files
    - Add `auto-filename-ignore: true` to a note's frontmatter to stop Auto Filename from renaming that note. `auto-filename: ignore` also works. Applies to automatic renames and "Rename all files".
- Rename all files
    - Renames every note in the folders listed under Include.
    - Back up your vault before you run it.

## Data access

Auto Filename reads and renames notes only inside the folders listed under Include. "Rename all files" walks those folders instead of the whole vault. `**` is the only setting that widens it to every folder. The plugin derives filenames locally from note contents and makes no network requests.

## Manual install

1. Download `main.js`, `styles.css`, and `manifest.json` from the [latest release](https://github.com/rcsaquino/obsidian-auto-filename/releases/latest).
2. Copy the files to `path_to_your_vault/.obsidian/plugins/obsidian-auto-filename`.

## Support my work

If you find Auto Filename useful, you can buy me a coffee on [Ko-fi](https://ko-fi.com/rcsaquino).

<a href='https://ko-fi.com/rcsaquino' target='_blank'><img height='72' style='border:0px;height:72px;' src='https://storage.ko-fi.com/cdn/kofi2.png?v=3' border='0' alt='Buy Me a Coffee at ko-fi.com' /></a>
