import {
	MarkdownView,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	SettingDefinitionItem,
	TFile,
	TFolder,
} from "obsidian";

interface PluginSettings {
	includeFolders: string[];
	useHeader: boolean;
	useFirstLine: boolean;
	isTitleHidden: boolean;
	supportYAML: boolean;
	includeEmojis: boolean;
	charCount: number;
	checkInterval: number;
	illegalCharReplacement: string;
}

const DEFAULT_SETTINGS: PluginSettings = {
	includeFolders: [],
	useHeader: true,
	useFirstLine: false,
	isTitleHidden: true,
	supportYAML: true,
	includeEmojis: true,
	charCount: 50,
	checkInterval: 500,
	illegalCharReplacement: " ",
};

// Characters that should be avoided in filenames
const ILLEGAL_FILENAME_CHARS = '\\/:*?"<>|#^[]';

function sanitizeIllegalReplacement(value: string): string {
	let sanitized = "";
	for (const char of value) {
		if (!ILLEGAL_FILENAME_CHARS.includes(char)) sanitized += char;
	}
	return sanitized;
}

function showInlineTitle(): boolean {
	return activeDocument.body.classList.contains("show-inline-title");
}

const INLINE_TITLE_HIDDEN_CLASS = "hide-inline-title";
const NEW_NOTE_FOCUS_WINDOW_MS = 2000;

// Global variables for "Rename all files" setting
let renamedFileCount = 0;
let tempNewPaths: string[] = [];

// Variables for debounce
let onTimeout = true;
let timeout: number;
let previousFile: string;

function normalizeFolderEntry(entry: string): string {
	// Strip Windows carriage returns / surrounding whitespace, drop trailing
	// slashes (except root "/"), and NFC-normalize so non-ASCII names
	// (e.g. Chinese) compare equal regardless of OS normalization.
	let folder = entry.replace(/\r/g, "").trim();
	if (folder.length > 1) folder = folder.replace(/\/+$/, "");
	return folder.normalize("NFC");
}

function inTargetFolder(file: TFile, settings: PluginSettings): boolean {
	if (settings.includeFolders.length === 0) return false; // False if user has no target folder selected

	const filePath = file.parent?.path;
	if (!filePath) return false;
	const normPath = filePath.normalize("NFC");

	for (const rawFolder of settings.includeFolders) {
		const folder = normalizeFolderEntry(rawFolder);
		if (!folder) continue;

		// Support "**" to match all folders in the vault
		if (folder === "**") {
			return true;
		}
		// Support recursive matching with POSIX-style "/**" suffix
		// e.g. "Notes/**" matches "Notes" and all nested subfolders
		// (including non-ASCII ones like "temp/**" covering "temp/\u811a\u672c")
		if (folder.endsWith("/**")) {
			const baseFolder = folder
				.slice(0, -3) // Remove "/**"
				.replace(/\/+$/, "")
				.normalize("NFC");
			// Match the base folder itself or any subfolder
			if (
				normPath === baseFolder ||
				normPath.startsWith(baseFolder + "/")
			) {
				return true;
			}
		} else {
			// Exact match (original behavior)
			if (normPath === folder) {
				return true;
			}
		}
	}

	return false; // False if all checks fail
}

// Roots of the folders the user asked Auto Filename to watch. Walking these
// instead of listing every vault file keeps file access inside the target
// folders; "**" is the explicit opt-in for the whole vault.
function targetFolderRoots(settings: PluginSettings): string[] {
	const roots = new Set<string>();
	for (const rawFolder of settings.includeFolders) {
		const folder = normalizeFolderEntry(rawFolder);
		if (!folder) continue;

		if (folder === "**") {
			roots.add("/");
		} else if (folder.endsWith("/**")) {
			const baseFolder = folder.slice(0, -3).replace(/\/+$/, "");
			roots.add(baseFolder === "" ? "/" : baseFolder);
		} else {
			roots.add(folder);
		}
	}
	return Array.from(roots);
}

function collectMarkdownFiles(
	folder: TFolder,
	out: TFile[],
	seen: Set<string>,
): void {
	for (const child of folder.children) {
		if (child instanceof TFile) {
			if (child.extension === "md" && !seen.has(child.path)) {
				seen.add(child.path);
				out.push(child);
			}
		} else if (child instanceof TFolder) {
			collectMarkdownFiles(child, out, seen);
		}
	}
}

// Frontmatter keys that opt an individual file out of auto-rename.
// Usage in a note's Properties / frontmatter:
// ---
// auto-filename-ignore: true
// ---
const IGNORE_KEYS = ["auto-filename-ignore", "auto_filename_ignore"];
const OPT_OUT_KEYS = ["auto-filename", "auto_filename"];
const OPT_OUT_VALUES = new Set([
	"ignore",
	"ignored",
	"disable",
	"disabled",
	"off",
	"false",
	"no",
	"0",
]);

function isOptedOut(
	frontmatter: Record<string, unknown> | undefined,
): boolean {
	if (!frontmatter) return false;

	for (const key of IGNORE_KEYS) {
		const value = frontmatter[key];
		if (value === true) return true;
		if (typeof value === "number" && value !== 0) return true;
		if (typeof value === "string") {
			const normalized = value.trim().toLowerCase();
			if (
				normalized !== "" &&
				!OPT_OUT_VALUES.has(normalized)
			) {
				// e.g. "true", "yes", "1" (anything truthy)
				return true;
			}
		}
	}

	for (const key of OPT_OUT_KEYS) {
		const value = frontmatter[key];
		if (value === false) return true;
		if (typeof value === "string") {
			const normalized = value
				.trim()
				.toLowerCase()
				.replace(/^["']|["']$/g, "");
			if (OPT_OUT_VALUES.has(normalized)) return true;
		}
	}

	return false;
}

// Fallback parser for when metadataCache isn't ready yet (e.g. right after
// typing frontmatter). Operates on the raw file content.
function hasIgnoreFlagInContent(content: string): boolean {
	if (!content.startsWith("---")) return false;
	const end = content.indexOf("---", 3);
	if (end === -1) return false;
	const yaml = content.slice(3, end);

	if (/auto[-_]filename[-_]ignore\s*:\s*(true|yes|1)\b/i.test(yaml))
		return true;

	const match = yaml.match(/auto[-_]filename\s*:\s*([^\n#]+)/i);
	if (match) {
		const normalized = match[1]
			.trim()
			.toLowerCase()
			.replace(/^["']|["']$/g, "");
		if (OPT_OUT_VALUES.has(normalized)) return true;
	}

	return false;
}

export default class AutoFilename extends Plugin {
	settings: PluginSettings;

	// Markdown files created moments ago. Obsidian opens a new note with a
	// rename focus, and the title must stay visible long enough to receive
	// it. Otherwise Obsidian falls back to focusing the view header title.
	private pendingTitleFocus = new WeakMap<TFile, number>();

	// Function for renaming files
	async renameFile(file: TFile, noDelay = false): Promise<void> {
		// Only process markdown notes. Skips Canvas (.canvas), images,
		// audio/video, PDFs, and other non-markdown files so their content
		// (e.g. Canvas JSON starting with "{") is never used as a filename
		// and they are never converted to .md.
		if (file.extension !== "md") return;

		if (!inTargetFolder(file, this.settings)) return; // Return if file is not within the target folder/s

		// Per-file opt-out via frontmatter cache (fast path, no IO).
		// Allows manually-renamed files to be excluded with:
		// ---
		// auto-filename-ignore: true
		// ---
		const frontmatter =
			this.app.metadataCache.getFileCache(file)?.frontmatter;
		if (isOptedOut(frontmatter)) return;

		// Debounce to avoid performance issues if noDelay is disabled or checkInterval is 0
		if (noDelay === false) {
			if (onTimeout) {
				// Clear timeout only if renameFile is called on the same file.
				if (previousFile == file.path) {
					window.clearTimeout(timeout);
				}

				previousFile = file.path;

				timeout = window.setTimeout(() => {
					onTimeout = false;
					void this.renameFile(file);
				}, this.settings.checkInterval);

				return;
			}

			onTimeout = true;
		}

		let content: string = await this.app.vault.cachedRead(file);

		// Per-file opt-out via raw frontmatter (fallback when cache is stale).
		// This also covers the "Rename all files" bulk action since it
		// routes through this same function.
		if (hasIgnoreFlagInContent(content)) return;

		// Supports YAML depending on user preference
		if (this.settings.supportYAML && content.startsWith("---")) {
			const index = content.indexOf("---", 3); // returns -1 if none
			if (index != -1) content = content.slice(index + 3).trimStart(); // Add 3 to cover "---" || Cleanup white spaces and newlines at start
		}

		// Defer rename while unresolved Templater tags (e.g. `<% tp.file.cursor(1) %>`)
		// are still in the filename-relevant portion. Templater replaces them on
		// execution (which fires another modify/create event), so renaming now would
		// briefly produce garbage like "<% tp.file.cursor(1) %>" or "Untitled".
		// Frontmatter Templater dates are already stripped above, so only body tags matter.
		{
			let relevant = content.slice(0, Number(this.settings.charCount));
			if (this.settings.useFirstLine) {
				const nl = relevant.indexOf("\n");
				if (nl !== -1) relevant = relevant.slice(0, nl);
			}
			if (
				relevant.includes("<%") &&
				/<%[\s\S]*?%>/.test(content)
			)
				return;
		}

		// Use the header as filename depending on user preference
		if (this.settings.useHeader && content[0] == "#") {
			const headerArr: string[] = [
				"# ",
				"## ",
				"### ",
				"#### ",
				"##### ",
				"###### ",
			];
			for (let i = 0; i < headerArr.length; i++) {
				if (content.startsWith(headerArr[i])) {
					const index = content.indexOf("\n");
					if (index != -1) content = content.slice(i + 2, index);
					break;
				}
			}
		}

		const illegalNames: string[] = [
			"CON",
			"PRN",
			"AUX",
			"NUL",
			"COM1",
			"COM2",
			"COM3",
			"COM4",
			"COM5",
			"COM6",
			"COM7",
			"COM8",
			"COM9",
			"COM0",
			"LPT1",
			"LPT2",
			"LPT3",
			"LPT4",
			"LPT5",
			"LPT6",
			"LPT7",
			"LPT8",
			"LPT9",
			"LPT0",
		]; // Special filenames that are illegal in some OSs
		let newFileName = "";

		// Takes the first n characters of the file and uses it as part of the filename.
		for (let i = 0; i < content.length; i++) {
			// Adds "..." after the last character if file characters > n
			if (i >= Number(this.settings.charCount)) {
				newFileName = newFileName.trimEnd();
				newFileName += "...";
				break;
			}
			const char = content[i];

			if (char === "\n") {
				// Ignore succeeding lines of text when determining filename depending on user preference.
				if (this.settings.useFirstLine) {
					newFileName = newFileName.trimEnd();
					newFileName += "..."; // Adds "..." at the end to indicate there might be more text.
					break;
				}
			}

			// Replace illegal characters in filenames with the user-configured
			// replacement (default: space) instead of deleting them, so
			// e.g. "3/7/9" becomes "3 7 9" instead of "379".
			// An empty replacement preserves the old strip behavior.
			if (!ILLEGAL_FILENAME_CHARS.includes(char)) {
				newFileName += char;
			} else {
				newFileName += this.settings.illegalCharReplacement ?? " ";
			}
		}

		// Remove emojis as set by user
		if (!this.settings.includeEmojis) {
			newFileName = newFileName.replace(
				/([\u2700-\u27BF]|[\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|[\u2011-\u26FF]|\uD83E[\uDD10-\uDDFF])/g,
				"",
			);
		}

		newFileName = newFileName
			.trim() // Trim white spaces
			.replace(/\s+/g, " "); // Replace consecutive whitespace characters with a space

		// Remove all leading "." to avoid naming issues.
		while (newFileName[0] == ".") {
			newFileName = newFileName.slice(1);
		}

		// Change to Untitled if newFileName outputs to nothing, or if it matches any of the illegal names.
		const isIllegalName =
			newFileName === "" ||
			illegalNames.includes(newFileName.toUpperCase());
		if (isIllegalName) newFileName = "Untitled";

		const parentPath =
			file.parent?.path === "/" ? "" : file.parent?.path + "/";

		let newPath = `${parentPath}${newFileName}.md`;

		// Duplicate checker: If file exists or newPath is in tempNewPaths, enter loop.
		let counter = 1;
		let fileExists: boolean =
			this.app.vault.getAbstractFileByPath(newPath) != null;
		while (fileExists || tempNewPaths.includes(newPath)) {
			if (file.path == newPath) return; // No need to rename if new filename == old filename
			counter += 1;
			newPath = `${parentPath}${newFileName} (${counter}).md`; // Adds (2), (3), (...) to avoid filename duplicates similar to windows.
			fileExists = this.app.vault.getAbstractFileByPath(newPath) != null;
		}

		// Populate tempNewPaths if noDelay is enabled to avoid duplicate bugs
		if (noDelay) {
			tempNewPaths.push(newPath);
		}

		// Rename file and increment renamedFileCount
		await this.app.fileManager.renameFile(file, newPath);
		renamedFileCount += 1;
	}

	// Markdown files inside the folders listed under Include. Walks the folder
	// tree from those roots instead of enumerating the whole vault.
	filesInTargetFolders(): TFile[] {
		const files: TFile[] = [];
		const seen = new Set<string>();

		for (const root of targetFolderRoots(this.settings)) {
			const folder =
				root === "/"
					? this.app.vault.getRoot()
					: this.app.vault.getAbstractFileByPath(root);
			if (folder instanceof TFolder) {
				collectMarkdownFiles(folder, files, seen);
			}
		}

		// Walking "Notes" also reaches "Notes/Sub", so apply the entry's
		// exact vs recursive rule to the files that were walked.
		return files.filter((file) => inTargetFolder(file, this.settings));
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	async loadSettings(): Promise<void> {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			await this.loadData(),
		);
	}

	onload(): void {
		// Start from defaults so event handlers never see undefined settings
		// while the persisted settings load.
		this.settings = Object.assign({}, DEFAULT_SETTINGS);
		void this.loadSettings();
		this.addSettingTab(new AutoFilenameSettings(this.app, this));

		// Triggers when vault is modified such as when editing files.
		// This is what triggers to rename the file
		this.registerEvent(
			this.app.vault.on("modify", (abstractFile) => {
				if (abstractFile instanceof TFile) {
					const noDelay = this.settings.checkInterval === 0; // enable noDelay if checkInterval is 0
					void this.renameFile(abstractFile, noDelay);
				}
			}),
		);

		// Triggers when a file is moved/renamed into a watched folder.
		// Without this, moved files keep their old name until next edit.
		// Self-triggered renames are safe: renameFile() no-ops when the
		// computed name already matches the current path.
		this.registerEvent(
			this.app.vault.on("rename", (abstractFile) => {
				if (abstractFile instanceof TFile) {
					const noDelay = this.settings.checkInterval === 0;
					void this.renameFile(abstractFile, noDelay);
				}
			}),
		);

		// Triggers when a file is created/copied into a watched folder
		// (e.g. copy-paste in the explorer, Note Composer extract).
		this.registerEvent(
			this.app.vault.on("create", (abstractFile) => {
				if (abstractFile instanceof TFile) {
					if (abstractFile.extension === "md") {
						this.pendingTitleFocus.set(
							abstractFile,
							Date.now(),
						);
					}
					const noDelay = this.settings.checkInterval === 0;
					void this.renameFile(abstractFile, noDelay);
				}
			}),
		);

		// Triggers when a file is opened.
		// Used for "Hide inline title for target folder" setting.
		this.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				if (!file) return;
				if (!showInlineTitle()) return;

				const shouldHide =
					this.settings.isTitleHidden &&
					inTargetFolder(file, this.settings);

				const target = activeDocument
					.querySelector(".workspace-leaf.mod-active")
					?.querySelector(".inline-title");
				if (!target) return;

				const createdAt = this.pendingTitleFocus.get(file);
				const isNewNote =
					createdAt !== undefined &&
					Date.now() - createdAt < NEW_NOTE_FOCUS_WINDOW_MS;
				if (createdAt !== undefined) {
					this.pendingTitleFocus.delete(file);
				}

				// Keep the title visible for a new note so Obsidian can put
				// its rename focus on the inline title. The focus handler
				// below hides it and moves focus to the note body. Hiding it
				// now makes Obsidian fall back to the view header title.
				if (shouldHide && isNewNote) {
					target.classList.remove(INLINE_TITLE_HIDDEN_CLASS);
				} else {
					target.classList.toggle(
						INLINE_TITLE_HIDDEN_CLASS,
						shouldHide,
					);
				}
			}),
		);

		// Obsidian focuses the inline title when a note opens with the rename
		// state (new note, unique note, obsidian://new). Move that focus to the
		// note body, then hide the title. Doing this on focus instead of on
		// file-open keeps Obsidian from falling back to the view header title.
		this.registerDomEvent(
			activeDocument,
			"focusin",
			(event) => {
				if (!showInlineTitle()) return;

				const target = event.target as Element | null;
				if (!target || typeof target.closest !== "function") return;
				const title = target.closest(".inline-title");
				if (!title || title.closest(".markdown-embed")) return;

				const view =
					this.app.workspace.getActiveViewOfType(MarkdownView);
				if (!view?.file) return;
				if (!view.containerEl.contains(title)) return;
				if (!this.settings.isTitleHidden) return;
				if (!inTargetFolder(view.file, this.settings)) return;

				title.classList.add(INLINE_TITLE_HIDDEN_CLASS);
				this.pendingTitleFocus.delete(view.file);
				view.editor.focus();
			},
			true,
		);
	}
}

class AutoFilenameSettings extends PluginSettingTab {
	plugin: AutoFilename;

	// Obsidian 1.13.0+ renders these definitions and indexes them for
	// settings search. Older versions fall back to display() below. Keeping
	// both is Obsidian's documented dual-support pattern.
	getSettingDefinitions(): SettingDefinitionItem<keyof PluginSettings>[] {
		return [
			{
				name: "Include",
				desc: "Folder paths where Auto Filename would auto rename files. Separate by new line. Case sensitive. Use ** for all folders, or folder/** for recursive matching.",
				control: {
					type: "textarea",
					key: "includeFolders",
					placeholder: "**\nfolder\nfolder/**",
					rows: 4,
				},
			},
			{
				name: "Use the header as filename",
				desc: "Use the header as filename if the file starts with a header",
				control: { type: "toggle", key: "useHeader" },
			},
			{
				name: "Only use the first line",
				desc: "Ignore succeeding lines of text when determining filename.",
				control: { type: "toggle", key: "useFirstLine" },
			},
			{
				name: "Hide inline title for target folder",
				desc: showInlineTitle()
					? 'Override "Editor > Display > Inline title" for files on the target folder.'
					: 'Enable "Editor > Display > Inline title" in options to use this setting.',
				control: {
					type: "toggle",
					key: "isTitleHidden",
					disabled: () => !showInlineTitle(),
				},
			},
			{
				name: "YAML support",
				desc: "Enables YAML support.",
				control: { type: "toggle", key: "supportYAML" },
			},
			{
				name: "Include Emojis",
				desc: "Include Emojis in the filename.",
				control: { type: "toggle", key: "includeEmojis" },
			},
			{
				name: "Character count",
				desc: "Auto Filename will use the first x number of characters in file as filename.",
				control: {
					type: "number",
					key: "charCount",
					placeholder: `10-100 (Default: ${DEFAULT_SETTINGS.charCount})`,
					min: 10,
					max: 100,
					defaultValue: DEFAULT_SETTINGS.charCount,
				},
			},
			{
				name: "Check interval",
				desc: "Interval in milliseconds of how often to rename files while editing. Increase if there's performance issues.",
				control: {
					type: "number",
					key: "checkInterval",
					placeholder: `Default: ${DEFAULT_SETTINGS.checkInterval}`,
					min: 0,
					defaultValue: DEFAULT_SETTINGS.checkInterval,
				},
			},
			{
				name: "Illegal character replacement",
				desc: 'Character(s) to replace illegal filename characters (\\ / : * ? " < > | # ^ [ ]) with. Leave empty to delete them.',
				control: {
					type: "text",
					key: "illegalCharReplacement",
					placeholder: `Default: "${DEFAULT_SETTINGS.illegalCharReplacement}" (space)`,
				},
			},
			{
				name: "Ignore individual files",
				desc: "Add `auto-filename-ignore: true` to a note's frontmatter (Properties) to prevent Auto Filename from renaming that file. Also accepts `auto-filename: ignore` in frontmatter. Applies to automatic renames and \"Rename all files\".",
			},
			{
				name: "Rename all files",
				desc: "Force rename all files on the target folder. Warning: To be safe, make sure you backup before proceeding.",
				render: (setting) => this.addRenameAllButton(setting),
			},
		];
	}

	// Two settings store a different shape than their control. The include
	// list is newline-separated text, and the replacement string is sanitized
	// as it is entered.
	getControlValue(key: string): unknown {
		if (key === "includeFolders") {
			return this.plugin.settings.includeFolders.join("\n");
		}
		return super.getControlValue(key);
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (key === "includeFolders") {
			// Split on \r?\n (Windows), trim, and drop empty lines so
			// entries like "temp/\u811a\u672c\r" still match.
			this.plugin.settings.includeFolders = String(value ?? "")
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line.length > 0);
		} else if (key === "illegalCharReplacement") {
			// Lone dots are safe because leading dots are trimmed from the
			// filename later.
			this.plugin.settings.illegalCharReplacement =
				sanitizeIllegalReplacement(String(value ?? ""));
		} else {
			await super.setControlValue(key, value);
			return;
		}
		await this.plugin.saveSettings();
	}

	display(): void {
		this.containerEl.empty();

		// Setting 1
		new Setting(this.containerEl)
			.setName("Include")
			.setDesc(
				"Folder paths where Auto Filename would auto rename files. Separate by new line. Case sensitive. Use ** for all folders, or folder/** for recursive matching.",
			)
			.addTextArea((text) => {
				text.setPlaceholder("**\nfolder\nfolder/**")
					.setValue(this.plugin.settings.includeFolders.join("\n"))
					.onChange(async (value) => {
						// Split on \r?\n (Windows), trim, and drop empty lines so
						// entries like "temp/\u811a\u672c\r" still match.
						this.plugin.settings.includeFolders = value
							.split(/\r?\n/)
							.map((s) => s.trim())
							.filter((s) => s.length > 0);
						await this.plugin.saveSettings();
					});
				text.inputEl.cols = 28;
				text.inputEl.rows = 4;
			});

		// Setting 2
		new Setting(this.containerEl)
			.setName("Use the header as filename")
			.setDesc(
				"Use the header as filename if the file starts with a header",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.useHeader)
					.onChange(async (value) => {
						this.plugin.settings.useHeader = value;
						await this.plugin.saveSettings();
					});
			});

		// Setting 3
		new Setting(this.containerEl)
			.setName("Only use the first line")
			.setDesc(
				"Ignore succeeding lines of text when determining filename.",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.useFirstLine)
					.onChange(async (value) => {
						this.plugin.settings.useFirstLine = value;
						await this.plugin.saveSettings();
					});
			});

		// Setting 4
		const shouldDisable = !showInlineTitle();
		const description: string = shouldDisable
			? 'Enable "Editor > Display > Inline title" in options to use this setting.'
			: 'Override "Editor > Display > Inline title" for files on the target folder.';
		const hideTitleSetting = new Setting(this.containerEl)
			.setName("Hide inline title for target folder")
			.setDesc(description)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.isTitleHidden)
					.onChange(async (value) => {
						this.plugin.settings.isTitleHidden = value;
						await this.plugin.saveSettings();
					});
			});
		// Disable this setting if Obsidian's "Inline title" setting is disabled.
		// NOTE: `Setting.setDisabled` requires Obsidian 1.2.3+, but minAppVersion
		// is 0.15.0, so apply the disabled state manually with long-available
		// APIs (`settingEl` / `controlEl`) instead.
		hideTitleSetting.settingEl.toggleClass(
			"auto-filename-disabled",
			shouldDisable,
		);
		hideTitleSetting.settingEl.toggleClass(
			"auto-filename-enabled",
			!shouldDisable,
		);
		const hideTitleInput =
			hideTitleSetting.controlEl.getElementsByTagName("input")[0];
		if (hideTitleInput) hideTitleInput.disabled = shouldDisable;

		// Setting 5
		new Setting(this.containerEl)
			.setName("YAML support")
			.setDesc("Enables YAML support.")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.supportYAML)
					.onChange(async (value) => {
						this.plugin.settings.supportYAML = value;
						await this.plugin.saveSettings();
					});
			});

		// Setting 6
		new Setting(this.containerEl)
			.setName("Include Emojis")
			.setDesc("Include Emojis in the filename.")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.includeEmojis)
					.onChange(async (value) => {
						this.plugin.settings.includeEmojis = value;
						await this.plugin.saveSettings();
					});
			});

		// Setting 7
		new Setting(this.containerEl)
			.setName("Character count")
			.setDesc(
				"Auto Filename will use the first x number of characters in file as filename.",
			)
			.addText((text) =>
				text
					.setPlaceholder(
						`10-100 (Default: ${DEFAULT_SETTINGS.charCount})`,
					)
					.setValue(String(this.plugin.settings.charCount))
					.onChange(async (value) => {
						const numVal = Number(value);
						if (numVal >= 10 && numVal <= 100) {
							this.plugin.settings.charCount = numVal;
							await this.plugin.saveSettings();
						}
					}),
			);

		// Setting 8
		new Setting(this.containerEl)
			.setName("Check interval")
			.setDesc(
				"Interval in milliseconds of how often to rename files while editing. Increase if there's performance issues.",
			)
			.addText((text) =>
				text
					.setPlaceholder(
						`Default: ${DEFAULT_SETTINGS.checkInterval}`,
					)
					.setValue(String(this.plugin.settings.checkInterval))
					.onChange(async (value) => {
						if (!isNaN(Number(value))) {
							this.plugin.settings.checkInterval = Number(value);
							await this.plugin.saveSettings();
						}
					}),
			);

		// Setting 9
		new Setting(this.containerEl)
			.setName("Illegal character replacement")
			.setDesc(
				"Character(s) to replace illegal filename characters (\\ / : * ? \" < > | # ^ [ ]) with. Leave empty to delete them.",
			)
			.addText((text) =>
				text
					.setPlaceholder(`Default: "${DEFAULT_SETTINGS.illegalCharReplacement}" (space)`)
					.setValue(this.plugin.settings.illegalCharReplacement ?? " ")
					.onChange(async (value) => {
						this.plugin.settings.illegalCharReplacement =
							sanitizeIllegalReplacement(value);
						await this.plugin.saveSettings();
					}),
			);

		// Setting 10
		new Setting(this.containerEl)
			.setName("Ignore individual files")
			.setDesc(
				"Add `auto-filename-ignore: true` to a note's frontmatter (Properties) to prevent Auto Filename from renaming that file. Also accepts `auto-filename: ignore` in frontmatter. Applies to automatic renames and \"Rename all files\".",
			);

		// Setting 11
		const renameAllSetting = new Setting(this.containerEl)
			.setName("Rename all files")
			.setDesc(
				"Force rename all files on the target folder. Warning: To be safe, make sure you backup before proceeding.",
			);
		this.addRenameAllButton(renameAllSetting);
	}

	private addRenameAllButton(setting: Setting): void {
		setting.addButton((button) =>
			button.setButtonText("Rename").onClick(() => {
				void this.renameAllInTargetFolders();
			}),
		);
	}

	private async renameAllInTargetFolders(): Promise<void> {
		const filesToRename = this.plugin.filesInTargetFolders();

		new Notice(`Renaming files, please wait...`);

		renamedFileCount = 0;
		tempNewPaths = [];
		await Promise.all(
			filesToRename.map((file) => this.plugin.renameFile(file, true)),
		);
		new Notice(`Renamed ${renamedFileCount}/${filesToRename.length} files.`);
	}
}
