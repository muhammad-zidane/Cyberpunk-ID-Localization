# Contributing

Thank you for your interest in **Cyberpunk-ID-Localization**. Before contributing code, documentation, or localization tooling improvements, please follow the rules below.

## 1. Strict Asset & Copyright Rules

- **NEVER commit proprietary game files:** Do not commit `.archive`, `.cr2w`, audio files, textures, or any extracted Cyberpunk 2077 resource files.
- **NEVER commit full extracted game text dumps:** Do not upload raw or converted `onscreens.json`, `onscreens_final.json`, or quest subtitle JSON dumps extracted from game archives.
- **NEVER commit third-party binaries:** Keep `tools/` (such as `WolvenKit.CLI`) out of Git.
- **NEVER commit local machine configuration or secrets:** Never commit `config/paths.local.json`, `.env*`, API keys, or machine-specific absolute paths.

## 2. Localization Formatting Rules

When proposing test entries or future translation mappings:

- Preserve all `<Rich ...>` and `</Rich>` markup tags in exact sequence.
- Preserve all engine placeholders (such as `{int_0}`, `{float_0}`, `{name_0}`) verbatim.
- Preserve bracketed stage cues (`[...]`) count and structure.
- Respect `femaleVariant` and `maleVariant` fields separately; leave empty variants empty unless the source string differentiates gender.
- Keep `primaryKey`, `secondaryKey`, and `stringId` untouched.

## 3. Local Setup & Required Verification

1. Configure your game path locally via `config/paths.local.json` (copied from [config/paths.example.json](config/paths.example.json)) or `CYBERPUNK_GAME_DIR`.
2. Ensure portable `WolvenKit.CLI` is present under `tools/wolvenkit-cli/`.
3. Run the verification sequence and confirm all checks pass before opening a pull request:
   ```bash
   npm run hash:capture
   npm run extract:sample
   npm run pack:poc
   npm run verify:roundtrip
   npm run hash:verify
   ```
4. Verify `git status` contains zero files under `tools/`, `work/`, `dist/`, or `config/paths.local.json`, and zero machine-specific paths in diffs.
5. In your pull request description, clearly separate **automated checks passed** from **in-game runtime tests** (never claim in-game verification unless you actually observed it in-game).

## 4. Licensing of Contributions

- Code, scripts, configuration templates, and documentation contributed to this repository are licensed under the **MIT License** (see [LICENSE](LICENSE)).
- Licensing for future full Indonesian translation assets has **not yet been decided**. Do not submit bulk translation content until a dedicated translation licensing decision is finalized.
