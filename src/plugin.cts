// SPDX-FileCopyrightText: The varlock-plugin-pasejo Authors
// SPDX-License-Identifier: 0BSD

// Reads secrets from pasejo stores. Every value goes through
// `pasejo secret resolve`, and the references varlock resolves together are
// collected into one call, in which pasejo decrypts each store once: a
// hardware identity such as a YubiKey asks for one touch per store, not one
// per value.
//
// pasejo's stderr is passed through to varlock's, so its prompts reach the
// terminal and its messages explain a failure. Nothing pasejo prints ends up
// in an error of this plugin: its stdout carries the values, and its stderr
// is never captured.

import { spawn } from 'node:child_process';
import { plugin, type Resolver } from 'varlock/plugin-lib';

const { SchemaError, ResolutionError } = plugin.ERRORS;

plugin.name = 'pasejo';
const { debug } = plugin;

const DEFAULT_ID = '_default';

// The window in which references join a batch: it closes once no reference
// arrived for QUIET_MS, and at the latest MAX_WAIT_MS after the first one.
// varlock starts every item that waits on nothing at once and the items
// waiting on plain values a few microtasks later, so the window holds the
// references of a load; the timers only bound how long a straggler can
// delay the call.
const QUIET_MS = 25;
const MAX_WAIT_MS = 250;

const INSTALL_TIP = [
    'Install pasejo from https://pasejo.org/ and put it on PATH,',
    'or name its executable with @initPasejo(bin=/path/to/pasejo).',
].join('\n');

/** One entry of the JSON object `pasejo secret resolve` reads. */
interface Reference {
    secret: string;
    store?: string;
    line?: number;
    field?: string;
}

interface Pending {
    reference: Reference;
    /** The name pasejo sees, prints in its messages and keys its reply by. */
    name: string;
    resolve: (value: string) => void;
    reject: (error: unknown) => void;
}

/** Output of a pasejo call; stderr goes to varlock's stderr instead. */
interface Run {
    status: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
}

function referenceKey(reference: Reference): string {
    return JSON.stringify([reference.store ?? null, reference.secret, reference.line ?? null, reference.field ?? null]);
}

function describe(reference: Reference): string {
    let description = reference.secret;
    if (reference.field !== undefined) {
        description += ` field ${reference.field}`;
    } else if (reference.line !== undefined) {
        description += ` line ${reference.line}`;
    }
    if (reference.store !== undefined) {
        description += ` in store ${reference.store}`;
    }
    return description;
}

function exitDescription(run: Run): string {
    return run.signal ? `was killed by ${run.signal}` : `exited with status ${run.status}`;
}

class PasejoInstance {
    private bin = 'pasejo';
    private store?: string;
    private offline = false;

    /** Every value of this load, settled or in flight, by referenceKey. */
    private readonly values = new Map<string, Promise<string>>();
    private queue = new Map<string, Pending>();
    private quietTimer?: NodeJS.Timeout;
    private maxTimer?: NodeJS.Timeout;

    constructor(readonly id: string) {}

    configure(options: { bin?: string; store?: string; offline?: boolean }): void {
        this.bin = options.bin ?? 'pasejo';
        this.store = options.store;
        this.offline = options.offline ?? false;
        debug('instance', this.id, 'bin:', this.bin, 'store:', this.store ?? '(default)', 'offline:', this.offline);
    }

    /** The value `reference` selects, read in the batch it joins. */
    value(reference: Reference, name: string): Promise<string> {
        const effective: Reference = { ...reference, store: reference.store ?? this.store };
        const key = referenceKey(effective);
        const known = this.values.get(key);
        if (known) {
            return known;
        }
        const promise = new Promise<string>((resolve, reject) => {
            this.queue.set(key, { reference: effective, name, resolve, reject });
        });
        this.values.set(key, promise);
        this.schedule();
        return promise;
    }

    /**
     * The names of the secrets directly below `prefix` in `store` (the
     * instance's store, else pasejo's default), from `pasejo secret list`.
     */
    async list(prefix: string, store: string | undefined): Promise<Array<string>> {
        const effectiveStore = store ?? this.store;
        const args = ['secret', 'list'];
        if (effectiveStore !== undefined) {
            args.push('--store', effectiveStore);
        }
        const run = await this.run(args, undefined);
        if (run.status !== 0) {
            throw new ResolutionError(
                `pasejo secret list ${exitDescription(run)}${effectiveStore === undefined ? '' : ` for store ${effectiveStore}`}`,
                { tip: "pasejo's own message is printed above this error." },
            );
        }
        const base = prefix.replace(/\/+$/, '');
        const start = base === '' ? '' : `${base}/`;
        return run.stdout
            .split('\n')
            .filter((name) => name !== '' && name.startsWith(start) && !name.slice(start.length).includes('/'));
    }

    private schedule(): void {
        clearTimeout(this.quietTimer);
        this.quietTimer = setTimeout(() => this.flush(), QUIET_MS);
        this.maxTimer ??= setTimeout(() => this.flush(), MAX_WAIT_MS);
    }

    private flush(): void {
        clearTimeout(this.quietTimer);
        clearTimeout(this.maxTimer);
        this.quietTimer = undefined;
        this.maxTimer = undefined;
        const batch = [...this.queue.values()];
        this.queue = new Map();
        if (batch.length > 0) {
            void this.resolveBatch(batch);
        }
    }

    private async resolveBatch(batch: Array<Pending>): Promise<void> {
        // The names double as labels in pasejo's messages. Two references of
        // one batch can carry the same name when two items share an entry
        // with different selections, so later ones get a counter.
        const request: Record<string, Reference> = {};
        const byName = new Map<string, Pending>();
        for (const pending of batch) {
            let name = pending.name;
            for (let counter = 2; byName.has(name); counter++) {
                name = `${pending.name} (${counter})`;
            }
            pending.name = name;
            byName.set(name, pending);
            request[name] = pending.reference;
        }
        const names = [...byName.keys()];
        debug('resolving', names.length, 'references:', names.join(', '));

        try {
            const run = await this.run(['secret', 'resolve'], JSON.stringify(request));
            if (run.status !== 0) {
                throw new ResolutionError(`pasejo secret resolve ${exitDescription(run)} for ${names.join(', ')}`, {
                    tip: [
                        "pasejo's own message is printed above this error.",
                        'pasejo resolves the references of one batch together, so one missing secret, line or field fails all of them.',
                    ],
                });
            }
            const values = parseValues(run.stdout);
            for (const [name, pending] of byName) {
                const value = values[name];
                if (typeof value === 'string') {
                    pending.resolve(value);
                } else {
                    pending.reject(new ResolutionError(`pasejo printed no value for ${describe(pending.reference)}`));
                }
            }
        } catch (error) {
            for (const pending of batch) {
                pending.reject(error);
            }
        }
    }

    /** Runs pasejo with `input` on stdin, collecting stdout. */
    private run(args: Array<string>, input: string | undefined): Promise<Run> {
        const argv = this.offline ? ['--offline', ...args] : args;
        return new Promise((resolve, reject) => {
            const child = spawn(this.bin, argv, { stdio: ['pipe', 'pipe', 'inherit'] });
            const chunks: Array<Buffer> = [];
            child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
            child.on('error', (error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') {
                    reject(new ResolutionError(`pasejo executable "${this.bin}" not found`, { tip: INSTALL_TIP }));
                } else {
                    reject(
                        new ResolutionError(
                            `pasejo executable "${this.bin}" could not be started: ${error.code ?? error.message}`,
                        ),
                    );
                }
            });
            child.on('close', (status, signal) => {
                resolve({ status, signal, stdout: Buffer.concat(chunks).toString('utf8') });
            });
            // pasejo can exit before it read stdin, e.g. when the store does
            // not exist; its exit status reports that, not the broken pipe.
            child.stdin.on('error', () => {});
            child.stdin.end(input ?? '');
        });
    }
}

/**
 * The object pasejo printed. The output itself never appears in an error:
 * it holds the values, and JSON.parse quotes the input it failed on.
 */
function parseValues(stdout: string): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(stdout);
    } catch {
        throw new ResolutionError('pasejo secret resolve printed output that is not JSON');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ResolutionError('pasejo secret resolve printed JSON that is not an object');
    }
    return parsed as Record<string, unknown>;
}

const instances = new Map<string, PasejoInstance>();

function staticString(resolver: Resolver | undefined, option: string): string | undefined {
    if (resolver === undefined) {
        return undefined;
    }
    if (!resolver.isStatic) {
        throw new SchemaError(`Expected ${option} to be a static value`);
    }
    const value = resolver.staticValue;
    if (typeof value !== 'string' || value === '') {
        throw new SchemaError(`Expected ${option} to be a non-empty string`);
    }
    return value;
}

function staticBoolean(resolver: Resolver | undefined, option: string): boolean | undefined {
    if (resolver === undefined) {
        return undefined;
    }
    if (!resolver.isStatic) {
        throw new SchemaError(`Expected ${option} to be a static value`);
    }
    const value = resolver.staticValue;
    if (value === true || value === 'true') {
        return true;
    }
    if (value === false || value === 'false') {
        return false;
    }
    throw new SchemaError(`Expected ${option} to be true or false`);
}

/**
 * The instance a resolver uses: the one `idArgument` names, else the one
 * without an id.
 */
function selectInstance(idArgument: Resolver | undefined, fn: string): string {
    if (instances.size === 0) {
        throw new SchemaError('No pasejo plugin instance found', {
            tip: 'Initialize one with the @initPasejo() root decorator',
        });
    }
    let id = DEFAULT_ID;
    if (idArgument !== undefined) {
        if (!idArgument.isStatic) {
            throw new SchemaError('Expected the instance id (first argument) to be a static value');
        }
        id = String(idArgument.staticValue);
    }
    if (!instances.has(id)) {
        const available = [...instances.keys()].filter((known) => known !== DEFAULT_ID);
        throw new SchemaError(
            id === DEFAULT_ID
                ? 'pasejo plugin instance without an id not found'
                : `pasejo plugin instance "${id}" not found`,
            {
                tip:
                    id === DEFAULT_ID
                        ? `Pass the id as the first argument, as in ${fn}(${available[0] ?? 'id'}, ...), or remove the id from @initPasejo`
                        : `Available ids: ${[...instances.keys()].join(', ')}`,
            },
        );
    }
    return id;
}

async function resolveString(resolver: Resolver | undefined, what: string): Promise<string | undefined> {
    if (resolver === undefined) {
        return undefined;
    }
    const value = await resolver.resolve();
    if (value === undefined || value === null || value === '') {
        return undefined;
    }
    if (typeof value !== 'string') {
        throw new SchemaError(`Expected ${what} to resolve to a string`);
    }
    return value;
}

function parseLine(value: unknown): number {
    const line = typeof value === 'number' ? value : Number(value);
    if (!Number.isInteger(line) || line === 0) {
        throw new SchemaError('Expected line to be a non-zero integer; negative lines count from the end');
    }
    return line;
}

plugin.registerRootDecorator({
    name: 'initPasejo',
    description: 'Initialize a pasejo plugin instance for pasejo() and pasejoBulk()',
    isFunction: true,
    process(argsVal: Resolver) {
        const objArgs = argsVal.objArgs ?? {};
        const known = new Set(['id', 'bin', 'store', 'offline']);
        for (const option of Object.keys(objArgs)) {
            if (!known.has(option)) {
                throw new SchemaError(`Unknown option "${option}". Valid options: ${[...known].join(', ')}`);
            }
        }
        if (argsVal.arrArgs?.length) {
            throw new SchemaError('Expected only key-value options, as in @initPasejo(store=work)');
        }
        const id = staticString(objArgs.id, 'id') ?? DEFAULT_ID;
        if (instances.has(id)) {
            throw new SchemaError(
                id === DEFAULT_ID
                    ? 'pasejo plugin instance without an id is already initialized'
                    : `pasejo plugin instance "${id}" is already initialized`,
            );
        }
        instances.set(id, new PasejoInstance(id));
        return {
            id,
            bin: staticString(objArgs.bin, 'bin'),
            store: staticString(objArgs.store, 'store'),
            offline: staticBoolean(objArgs.offline, 'offline'),
        };
    },
    execute({ id, bin, store, offline }: { id: string; bin?: string; store?: string; offline?: boolean }) {
        instances.get(id)?.configure({ bin, store, offline });
    },
});

interface PasejoState {
    id: string;
    entry: Resolver | undefined;
    inferredEntry: string | undefined;
    store: Resolver | undefined;
    line: Resolver | undefined;
    field: Resolver | undefined;
    name: string | undefined;
}

plugin.registerResolverFunction({
    name: 'pasejo',
    label: 'Read a secret from a pasejo store',
    impliesSensitive: true,
    argsSchema: {
        type: 'mixed',
        arrayMaxLength: 2,
    },
    process(this: Resolver): PasejoState {
        const objArgs = this.objArgs ?? {};
        const known = new Set(['store', 'line', 'field']);
        for (const option of Object.keys(objArgs)) {
            if (!known.has(option)) {
                throw new SchemaError(`Unknown option "${option}". Valid options: ${[...known].join(', ')}`);
            }
        }
        if (objArgs.line !== undefined && objArgs.field !== undefined) {
            throw new SchemaError('Expected either line or field, not both');
        }
        if (objArgs.line?.isStatic) {
            parseLine(objArgs.line.staticValue);
        }
        const arrArgs = this.arrArgs ?? [];
        const id = selectInstance(arrArgs.length === 2 ? arrArgs[0] : undefined, 'pasejo');
        const entry = arrArgs.length === 2 ? arrArgs[1] : arrArgs[0];
        // The parent is the config item (or decorator) this call belongs to;
        // varlock keeps it private, so it is read the way its own plugins do.
        const itemKey = (this as unknown as { parent?: { key?: unknown } }).parent?.key;
        const name = typeof itemKey === 'string' && itemKey !== '' ? itemKey : undefined;
        if (entry === undefined && name === undefined) {
            throw new SchemaError('Could not infer the entry from the item key', {
                tip: 'Name the entry, as in pasejo("path/to/secret")',
            });
        }
        if (entry?.isStatic && (typeof entry.staticValue !== 'string' || entry.staticValue === '')) {
            throw new SchemaError('Expected the entry to be a non-empty string');
        }
        return {
            id,
            entry,
            inferredEntry: entry === undefined ? name : undefined,
            store: objArgs.store,
            line: objArgs.line,
            field: objArgs.field,
            name,
        };
    },
    async resolve(this: Resolver, state: PasejoState) {
        const instance = instances.get(state.id);
        if (instance === undefined) {
            throw new SchemaError(`pasejo plugin instance "${state.id}" not found`);
        }
        const secret = (await resolveString(state.entry, 'the entry')) ?? state.inferredEntry;
        if (secret === undefined) {
            throw new SchemaError('Expected the entry to resolve to a non-empty string');
        }
        const reference: Reference = { secret };
        const store = await resolveString(state.store, 'store');
        if (store !== undefined) {
            reference.store = store;
        }
        const field = await resolveString(state.field, 'field');
        if (field !== undefined) {
            reference.field = field;
        }
        if (state.line !== undefined) {
            reference.line = parseLine(await state.line.resolve());
        }
        return instance.value(reference, state.name ?? describe(reference));
    },
});

interface BulkState {
    id: string;
    prefix: Resolver | undefined;
    store: Resolver | undefined;
}

plugin.registerResolverFunction({
    name: 'pasejoBulk',
    label: 'Read the secrets below a path of a pasejo store as a JSON object',
    impliesSensitive: true,
    argsSchema: {
        type: 'mixed',
        arrayMaxLength: 2,
    },
    process(this: Resolver): BulkState {
        const objArgs = this.objArgs ?? {};
        for (const option of Object.keys(objArgs)) {
            if (option !== 'store') {
                throw new SchemaError(`Unknown option "${option}". Valid options: store`);
            }
        }
        const arrArgs = this.arrArgs ?? [];
        const id = selectInstance(arrArgs.length === 2 ? arrArgs[0] : undefined, 'pasejoBulk');
        const prefix = arrArgs.length === 2 ? arrArgs[1] : arrArgs[0];
        return { id, prefix, store: objArgs.store };
    },
    async resolve(this: Resolver, state: BulkState) {
        const instance = instances.get(state.id);
        if (instance === undefined) {
            throw new SchemaError(`pasejo plugin instance "${state.id}" not found`);
        }
        const prefix = (await resolveString(state.prefix, 'the prefix')) ?? '';
        const store = await resolveString(state.store, 'store');
        const secrets = await instance.list(prefix, store);
        debug('bulk', secrets.length, 'secrets below', prefix || '(root)');
        const entries = await Promise.all(
            secrets.map(async (secret) => {
                const reference: Reference = store === undefined ? { secret } : { secret, store };
                const key = secret.slice(secret.lastIndexOf('/') + 1);
                return [key, await instance.value(reference, secret)] as const;
            }),
        );
        return JSON.stringify(Object.fromEntries(entries));
    },
});
