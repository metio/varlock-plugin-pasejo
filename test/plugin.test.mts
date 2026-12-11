// SPDX-FileCopyrightText: The varlock-plugin-pasejo Authors
// SPDX-License-Identifier: 0BSD

// Loads secrets from a throwaway pasejo store through the varlock CLI and
// the built plugin in dist/. PASEJO_BIN selects the pasejo executable,
// `pasejo` on PATH otherwise. Nothing outside a temporary directory is read
// or written: pasejo's configuration, data and identity, varlock's user
// directory and HOME all live there.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const varlock = path.join(root, 'node_modules', '.bin', 'varlock');
const work = mkdtempSync(path.join(tmpdir(), 'varlock-plugin-pasejo-'));
const calls = path.join(work, 'calls');
const counting = path.join(work, 'pasejo-counting');

const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: path.join(work, 'home'),
    XDG_CONFIG_HOME: path.join(work, 'home', '.config'),
    PASEJO_CONFIG: path.join(work, 'pasejo.toml'),
    PASEJO_DATA_DIR: path.join(work, 'pasejo-data'),
    VARLOCK_TELEMETRY_DISABLED: '1',
    NO_COLOR: '1',
};

function which(command: string): string {
    return execFileSync('sh', ['-c', 'command -v "$1"', 'sh', command], { encoding: 'utf8' }).trim();
}

function pasejo(args: Array<string>, input?: string): void {
    execFileSync(which(process.env.PASEJO_BIN ?? 'pasejo'), args, { env, input, stdio: ['pipe', 'ignore', 'pipe'] });
}

function script(name: string, body: string): string {
    const file = path.join(work, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
}

interface Load {
    status: number | null;
    output: string;
    values: Record<string, string> | undefined;
}

/** Runs `varlock load --format json` on `schema`, the plugin's header added. */
function load(header: string, items: string): Load {
    const project = mkdtempSync(path.join(work, 'project-'));
    writeFileSync(path.join(project, '.env.schema'), `# @plugin(${root})\n${header}\n# ---\n${items}\n`);
    const result = spawnSync(varlock, ['load', '--format', 'json'], { cwd: project, env, encoding: 'utf8' });
    let values: Record<string, string> | undefined;
    try {
        values = JSON.parse(result.stdout);
    } catch {
        values = undefined;
    }
    return { status: result.status, output: result.stdout + result.stderr, values };
}

function pasejoCalls(): Array<string> {
    return existsSync(calls)
        ? readFileSync(calls, 'utf8')
              .split('\n')
              .filter((line) => line !== '')
        : [];
}

before(() => {
    assert.ok(existsSync(path.join(root, 'dist', 'plugin.cjs')), 'dist/plugin.cjs is missing; run npm run build first');
    mkdirSync(env.HOME as string, { recursive: true });
    const real = which(process.env.PASEJO_BIN ?? 'pasejo');
    // pasejo requires post-quantum recipients for a new store.
    execFileSync('age-keygen', ['-pq', '-o', path.join(work, 'identity')], { stdio: 'ignore' });
    const recipient = execFileSync('age-keygen', ['-y', path.join(work, 'identity')], { encoding: 'utf8' }).trim();
    for (const store of ['main', 'work']) {
        pasejo(['store', 'add', '--name', store, '--path', path.join(work, `store-${store}`)]);
        pasejo(['identity', 'add', '--store', store, '--file', path.join(work, 'identity')]);
        pasejo(['recipient', 'add', '--store', store, '--public-key', recipient]);
    }
    pasejo(['store', 'set-default', 'main']);
    pasejo(['secret', 'add', 'database'], 'value-of-database\nusername: alice\n');
    pasejo(['secret', 'add', 'api/token'], 'tok-123456');
    pasejo(['secret', 'add', 'INFERRED_KEY'], 'inferred-value');
    pasejo(['secret', 'add', 'app/A_KEY'], 'value-a');
    pasejo(['secret', 'add', 'app/B_KEY'], 'value-b\nsecond line');
    pasejo(['secret', 'add', 'app/nested/C_KEY'], 'value-c');
    pasejo(['secret', 'add', '--store', 'work', 'deploy/key'], 'work-key');
    // Records every pasejo invocation, so the tests can count them.
    script('pasejo-counting', `echo "$*" >> '${calls}'\nexec '${real}' "$@"`);
});

after(() => {
    rmSync(work, { recursive: true, force: true });
});

beforeEach(() => {
    rmSync(calls, { force: true });
});

describe('pasejo()', () => {
    test('reads the first line, a field, a line and the item key with one pasejo call', () => {
        const result = load(
            `# @initPasejo(bin=${counting})`,
            [
                'TOKEN=pasejo("api/token")',
                'DB_SECRET=pasejo("database")',
                'DB_USER=pasejo("database", field=username)',
                'DB_LAST=pasejo("database", line=-1)',
                'INFERRED_KEY=pasejo()',
            ].join('\n'),
        );
        assert.equal(result.status, 0, result.output);
        assert.deepEqual(result.values, {
            TOKEN: 'tok-123456',
            DB_SECRET: 'value-of-database',
            DB_USER: 'alice',
            DB_LAST: 'username: alice',
            INFERRED_KEY: 'inferred-value',
        });
        assert.deepEqual(pasejoCalls(), ['secret resolve']);
    });

    test('reads several stores in the same call, the instance store applying where none is given', () => {
        const result = load(
            `# @initPasejo(bin=${counting}, store=work)`,
            ['DEPLOY=pasejo("deploy/key")', 'TOKEN=pasejo("api/token", store=main)'].join('\n'),
        );
        assert.equal(result.status, 0, result.output);
        assert.deepEqual(result.values, { DEPLOY: 'work-key', TOKEN: 'tok-123456' });
        assert.deepEqual(pasejoCalls(), ['secret resolve']);
    });

    test('joins references whose entry is computed from other items into the same call', () => {
        const result = load(
            `# @initPasejo(bin=${counting})`,
            [
                'APP=app',
                'A=pasejo(concat($APP, "/A_KEY"))',
                'B=pasejo(concat($APP, "/B_KEY"))',
                'TOKEN=pasejo("api/token")',
            ].join('\n'),
        );
        assert.equal(result.status, 0, result.output);
        assert.deepEqual(result.values, { APP: 'app', A: 'value-a', B: 'value-b', TOKEN: 'tok-123456' });
        assert.deepEqual(pasejoCalls(), ['secret resolve']);
    });

    test('reads through the instance an id selects', () => {
        const result = load(
            `# @initPasejo(bin=${counting})\n# @initPasejo(id=work, bin=${counting}, store=work)`,
            ['TOKEN=pasejo("api/token")', 'DEPLOY=pasejo(work, "deploy/key")'].join('\n'),
        );
        assert.equal(result.status, 0, result.output);
        assert.deepEqual(result.values, { TOKEN: 'tok-123456', DEPLOY: 'work-key' });
    });

    test('passes --offline to pasejo', () => {
        const result = load(`# @initPasejo(bin=${counting}, offline=true)`, 'TOKEN=pasejo("api/token")');
        assert.equal(result.status, 0, result.output);
        assert.deepEqual(pasejoCalls(), ['--offline secret resolve']);
    });

    test('fails every value of a batch with a missing field, naming the item and printing no value', () => {
        const result = load(
            `# @initPasejo(bin=${counting})`,
            ['DB_SECRET=pasejo("database")', 'DB_PORT=pasejo("database", field=port)'].join('\n'),
        );
        assert.notEqual(result.status, 0);
        assert.match(result.output, /pasejo secret resolve exited with status 1 for [A-Z_, ]*DB_PORT/);
        assert.doesNotMatch(result.output, /value-of-database/);
        assert.deepEqual(pasejoCalls(), ['secret resolve']);
    });

    test('keeps output of pasejo that is not JSON out of the error', () => {
        const fake = script('pasejo-not-json', "cat > /dev/null\necho 'leaked-value-123'");
        const result = load(`# @initPasejo(bin=${fake})`, 'TOKEN=pasejo("api/token")');
        assert.notEqual(result.status, 0);
        assert.match(result.output, /printed output that is not JSON/);
        assert.doesNotMatch(result.output, /leaked-value-123/);
    });

    test('names a pasejo executable that does not exist', () => {
        const result = load(`# @initPasejo(bin=${path.join(work, 'no-such-pasejo')})`, 'TOKEN=pasejo("api/token")');
        assert.notEqual(result.status, 0);
        assert.match(result.output, /pasejo executable ".*no-such-pasejo" not found/);
    });

    test('refuses line and field together', () => {
        const result = load(`# @initPasejo(bin=${counting})`, 'DB=pasejo("database", line=2, field=username)');
        assert.notEqual(result.status, 0);
        assert.match(result.output, /either line or field, not both/);
        assert.deepEqual(pasejoCalls(), []);
    });

    test('refuses a call without an instance', () => {
        const result = load('', 'TOKEN=pasejo("api/token")');
        assert.notEqual(result.status, 0);
        assert.match(result.output, /No pasejo plugin instance found/);
    });
});

describe('pasejoBulk()', () => {
    test('sets the first lines of the secrets directly below a prefix, named by their last segment', () => {
        const result = load(
            `# @initPasejo(bin=${counting})\n# @setValuesBulk(pasejoBulk("app"))`,
            ['A_KEY=', 'B_KEY=', '# @required=false', 'C_KEY='].join('\n'),
        );
        assert.equal(result.status, 0, result.output);
        assert.deepEqual(result.values, { A_KEY: 'value-a', B_KEY: 'value-b' });
        assert.deepEqual(pasejoCalls(), ['secret list', 'secret resolve']);
    });

    test('lists and reads the store it names', () => {
        const result = load(
            `# @initPasejo(bin=${counting})\n# @setValuesBulk(pasejoBulk("deploy", store=work), createMissing=true)`,
            '',
        );
        assert.equal(result.status, 0, result.output);
        assert.deepEqual(result.values, { key: 'work-key' });
        assert.deepEqual(pasejoCalls(), ['secret list --store work', 'secret resolve']);
    });
});
