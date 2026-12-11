<!--
SPDX-FileCopyrightText: The varlock-plugin-pasejo Authors
SPDX-License-Identifier: 0BSD
-->

# varlock-plugin-pasejo

A [varlock](https://varlock.dev/) plugin that reads secrets from [pasejo](https://pasejo.org/) stores. It passes every reference to `pasejo secret resolve`, collecting the references varlock resolves together into a single call, so pasejo decrypts each store once per load. A hardware identity such as a YubiKey then asks for one touch per store instead of one per variable, which is what `exec(\`pasejo secret show ...\`)` costs.

The plugin needs a pasejo release that has `pasejo secret resolve`, 2026.11.19 or later, and varlock 1.26 or later. Its tests run against pasejo 2026.12.11.

## Installation

In a project with a `package.json`, install the plugin and register it without a version:

```sh
npm install --save-dev varlock-plugin-pasejo
```

```env-spec
# @plugin(varlock-plugin-pasejo)
```

Without a `package.json`, name a fixed version, which varlock downloads from npm after asking for confirmation the first time; `varlock install-plugin varlock-plugin-pasejo@<version>` downloads it ahead of time:

```env-spec
# @plugin(varlock-plugin-pasejo@<version>)
```

## Usage

```env-spec
# @plugin(varlock-plugin-pasejo)
# @initPasejo(store=work)
# ---

# The first line of the secret, the password by pasejo's convention.
GITHUB_TOKEN=pasejo("api/github.com/token")

# The value of the `username: ...` line.
DB_USER=pasejo("db/prod", field=username)

# The second line, and the last line.
DB_HOST=pasejo("db/prod", line=2)
DB_NOTE=pasejo("db/prod", line=-1)

# Another store than the one @initPasejo names.
STRIPE_KEY=pasejo("stripe/live", store=personal)

# Without an entry, the item key is the entry: reads the secret DEPLOY_KEY.
DEPLOY_KEY=pasejo()
```

### `@initPasejo`

The root decorator creates an instance of the plugin. Its options are all optional and must be static values:

- `store`: the store a reference reads when it names none. Without it, pasejo's default store applies.
- `bin`: the pasejo executable. Without it, the plugin runs `pasejo` from `PATH`.
- `offline`: `true` skips the stores' pull hooks.
- `id`: the instance's name, for several instances with different options.

pasejo runs with varlock's environment, so `PASEJO_CONFIG` and `PASEJO_DEFAULT_STORE` apply as usual.

```env-spec
# @initPasejo(store=work)
# @initPasejo(id=ci, bin=/opt/pasejo/bin/pasejo, offline=true)
# ---
TOKEN=pasejo("api/token")
CI_TOKEN=pasejo(ci, "api/token")
```

### `pasejo()`

`pasejo(entry, store=, line=, field=)` returns the value one reference selects:

- `entry`: the secret's path. `pasejo()` without it reads the secret named like the item, and `pasejo(id, entry)` reads through the instance `id`.
- `store`: the store to read, in place of the instance's store.
- `line`: the line to return, counted from 1; negative lines count from the end. Without `line` and `field`, the first line.
- `field`: the value of the line `FIELD: value`. A reference names `line` or `field`, not both.

Items using `pasejo()` are sensitive unless they say otherwise.

### `pasejoBulk()`

`pasejoBulk(prefix, store=)` reads the secrets directly below `prefix`, as `pasejo secret list` names them, and returns a JSON object of their first lines keyed by the last segment of each path. With `@setValuesBulk`, it sets the items of those names:

```env-spec
# @plugin(varlock-plugin-pasejo)
# @initPasejo()
# @setValuesBulk(pasejoBulk("app/prod"))
# ---

# Set from app/prod/DATABASE_URL and app/prod/STRIPE_KEY.
DATABASE_URL=
STRIPE_KEY=
```

Secrets further down, such as `app/prod/aws/KEY`, are left out. Without a prefix, `pasejoBulk()` reads the secrets at the top of the store, and `pasejoBulk(id, prefix)` reads through the instance `id`.

## Behavior

varlock resolves items in parallel. The plugin waits until no new reference arrived for 25 ms, at most 250 ms after the first one, and passes everything it collected to one `pasejo secret resolve`, which decrypts each store it names once. References whose entry is computed from plain values, such as `pasejo(concat($APP_ENV, "/db"))`, arrive in the same window. A reference whose entry depends on another `pasejo()` value can only be read after that value, in a second call. Each reference is read once per load, however many items use it.

`pasejoBulk()` lists the store with `pasejo secret list` before it reads the values, so it decrypts that store once more. `@setValuesBulk` runs before varlock resolves the items, so its values and the items' references are read in separate calls.

pasejo resolves the references of a call together: one missing secret, line or field, or a store that does not exist, fails every value of that call. The error names the items of the call, and pasejo's own message on stderr says which reference failed.

pasejo's stderr goes to varlock's stderr, so its prompts for a passphrase or a touch reach the terminal. Nothing pasejo prints appears in an error of this plugin: its stdout carries the values, and its stderr is never captured.

## Development

The toolchain comes from breto: `eval "$(breto env)"` puts node, pasejo, age, biome and the lints on `PATH`.

| Command | What it does |
| --- | --- |
| `breto run build` | Installs the npm dependencies and compiles `src/plugin.cts` to `dist/plugin.cjs`. |
| `breto run test` | Builds the plugin, creates a throwaway pasejo store, and loads secrets from it through the varlock CLI. `PASEJO_BIN` selects another pasejo executable. |
| `breto run ci-lint` | Every lint: typos, yamllint, actionlint, zizmor, markdownlint, Renovate's config validator, biome, and the TypeScript type check. |

To try a checkout in a project, register its directory: `# @plugin(/path/to/varlock-plugin-pasejo)` loads `dist/plugin.cjs` through the `./plugin` export of its `package.json`.

## License

[0BSD](LICENSES/0BSD.txt).
