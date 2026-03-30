import * as fs from "node:fs";
import * as path from "node:path";
import { parse as shellParse } from "shell-quote";
import shell from "shelljs";

type Stage = { cmd: string; args: string[] };

const ALLOWED_COMMANDS = new Set([
    "cat",
    "grep",
    "sed",
    "head",
    "tail",
    "sort",
    "uniq",
    "find",
    "ls",
    "echo",
    "wc",
    "xargs",
    "cp",
    "mv",
    "rm",
    "mkdir",
    "touch",
    "chmod",
    "ln",
    "pwd",
    "cd",
]);

const READ_ONLY_ALLOWED_COMMANDS = new Set([
    "cat",
    "grep",
    "head",
    "tail",
    "sort",
    "uniq",
    "find",
    "ls",
    "echo",
    "wc",
    "xargs",
    "pwd",
]);

const REDIRECT_OPS = new Set([">", ">>"]);

const UNSUPPORTED_OPS = new Set([
    "&&",
    "||",
    ";;",
    "|&",
    "<(",
    ">&",
    "&",
    ";",
    "(",
    ")",
]);

function expandGlob(pattern: string, cwd: string): string[] {
    const dir = path.dirname(pattern);
    const base = path.basename(pattern);
    const absDir = path.isAbsolute(dir) ? dir : path.resolve(cwd, dir);
    try {
        const entries = fs.readdirSync(absDir) as string[];
        const matches = entries.filter((e) => globMatch(base, e));
        if (matches.length === 0) return [pattern];
        return matches.map((m) => path.join(dir, m));
    } catch {
        return [pattern];
    }
}

function globMatch(pattern: string, name: string): boolean {
    let pi = 0;
    let ni = 0;
    let starPi = -1;
    let starNi = -1;
    while (ni < name.length) {
        if (
            pi < pattern.length &&
            (pattern[pi] === "?" || pattern[pi] === name[ni])
        ) {
            pi++;
            ni++;
        } else if (pi < pattern.length && pattern[pi] === "*") {
            starPi = pi;
            starNi = ni;
            pi++;
        } else if (starPi !== -1) {
            pi = starPi + 1;
            starNi++;
            ni = starNi;
        } else {
            return false;
        }
    }
    while (pi < pattern.length && pattern[pi] === "*") pi++;
    return pi === pattern.length;
}

type Redirect = { op: ">" | ">>"; file: string };
type ParsedCommand = { stages: Stage[]; redirect?: Redirect };

function parseCommand(
    command: string,
    cwd: string,
    allowedCommands: Set<string> = ALLOWED_COMMANDS,
): ParsedCommand | { error: string } {
    const tokens = shellParse(command);
    const stages: Stage[] = [];
    let current: string[] = [];
    let redirect: Redirect | undefined;

    for (let ti = 0; ti < tokens.length; ti++) {
        const token = tokens[ti]!;
        if (typeof token === "string") {
            current.push(token);
        } else if ("op" in token) {
            if (token.op === "|") {
                if (current.length === 0)
                    return { error: "Empty command before pipe" };
                stages.push({ cmd: current[0]!, args: current.slice(1) });
                current = [];
            } else if (REDIRECT_OPS.has(token.op)) {
                if (current.length === 0)
                    return { error: "Empty command before redirect" };
                stages.push({ cmd: current[0]!, args: current.slice(1) });
                current = [];
                const nextToken = tokens[ti + 1];
                if (typeof nextToken !== "string") {
                    return { error: `Expected filename after ${token.op}` };
                }
                redirect = { op: token.op as ">" | ">>", file: nextToken };
                ti++;
            } else if (UNSUPPORTED_OPS.has(token.op)) {
                return {
                    error: `Unsupported operator: ${token.op}. This tool supports only linear pipelines (cmd | cmd | ...). No loops, conditionals, or command separators.`,
                };
            }
        } else if (
            "pattern" in token &&
            typeof (token as { pattern?: string }).pattern === "string"
        ) {
            const expanded = expandGlob(
                (token as { pattern: string }).pattern,
                cwd,
            );
            current.push(...expanded);
        }
    }

    if (current.length > 0) {
        stages.push({ cmd: current[0]!, args: current.slice(1) });
    }

    if (stages.length === 0) return { error: "Empty command" };

    for (const stage of stages) {
        if (!allowedCommands.has(stage.cmd)) {
            return {
                error: `Command not allowed: ${stage.cmd}. Allowed commands: ${Array.from(allowedCommands).join(", ")}`,
            };
        }
    }

    return { stages, redirect };
}

type ShellResult = { stdout: string; stderr: string; code: number };

function toResult(ret: ReturnType<typeof shell.cat>): ShellResult {
    return {
        stdout: ret.stdout ?? ret.toString(),
        stderr: ret.stderr ?? "",
        code: ret.code ?? 0,
    };
}

// --- Custom command implementations ---

function parseFlags(
    args: string[],
    known: string,
): { flags: Set<string>; rest: string[] } {
    const flags = new Set<string>();
    const rest: string[] = [];
    for (const a of args) {
        if (a === "--") {
            rest.push(...args.slice(args.indexOf(a) + 1));
            break;
        }
        if (a.startsWith("-") && a.length > 1 && !a.startsWith("--")) {
            for (const c of a.slice(1)) {
                if (known.includes(c)) {
                    flags.add(c);
                } else {
                    return { flags, rest: [`UNKNOWN_FLAG:${c}`] };
                }
            }
        } else {
            rest.push(a);
        }
    }
    return { flags, rest };
}

function grepFile(
    filePath: string,
    re: RegExp,
    flags: { n: boolean; v: boolean; l: boolean; c: boolean; H: boolean },
    displayName: string,
): { lines: string[]; matched: boolean } {
    try {
        const content = fs.readFileSync(filePath, "utf8");
        const lines = content.split("\n");
        const matchedLines: string[] = [];

        for (let i = 0; i < lines.length; i++) {
            const hit = re.test(lines[i]!);
            if (hit !== flags.v) {
                const prefix =
                    (flags.H ? `${displayName}:` : "") +
                    (flags.n ? `${i + 1}:` : "");
                matchedLines.push(`${prefix}${lines[i]}`);
            }
        }

        if (flags.l) {
            return {
                lines: matchedLines.length > 0 ? [displayName] : [],
                matched: matchedLines.length > 0,
            };
        }
        if (flags.c) {
            const count = String(matchedLines.length);
            return {
                lines: [flags.H ? `${displayName}:${count}` : count],
                matched: matchedLines.length > 0,
            };
        }
        return { lines: matchedLines, matched: matchedLines.length > 0 };
    } catch (_e) {
        return { lines: [], matched: false };
    }
}

function grepRecursive(
    dir: string,
    re: RegExp,
    flags: { n: boolean; v: boolean; l: boolean; c: boolean; H: boolean },
    basePath: string,
): string[] {
    const results: string[] = [];
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return [];
    }
    for (const entry of entries) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        const fullPath = path.join(dir, entry.name);
        const relPath = path.join(basePath, entry.name);
        if (entry.isDirectory()) {
            results.push(...grepRecursive(fullPath, re, flags, relPath));
        } else {
            const { lines } = grepFile(fullPath, re, flags, relPath);
            results.push(...lines);
        }
    }
    return results;
}

function cmdGrep(args: string[], stdin: string | null): ShellResult {
    const { flags, rest } = parseFlags(args, "rRnivlcEHw");
    if (rest.length > 0 && rest[0]?.startsWith("UNKNOWN_FLAG:")) {
        const flag = rest[0]?.split(":")[1];
        return {
            stdout: "",
            stderr: `grep: unknown flag: -${flag}. Supported flags: -r, -R, -n, -i, -v, -l, -c, -E, -H, -w`,
            code: 2,
        };
    }

    const recursive = flags.has("r") || flags.has("R");
    // -E is accepted but JS regex is already "extended", so it's a no-op
    const ignoreCase = flags.has("i");
    const lineNumbers = flags.has("n");
    const invert = flags.has("v");
    const filenamesOnly = flags.has("l");
    const countOnly = flags.has("c");
    const wordMatch = flags.has("w");

    if (rest.length === 0) {
        return { stdout: "", stderr: "grep: no pattern provided", code: 2 };
    }

    let patternStr = rest[0]!;
    if (wordMatch) {
        patternStr = `\\b${patternStr}\\b`;
    }

    let re: RegExp;
    try {
        re = new RegExp(patternStr, ignoreCase ? "i" : "");
    } catch (e) {
        return {
            stdout: "",
            stderr: `grep: invalid regex pattern '${rest[0]}': ${e instanceof Error ? e.message : String(e)}`,
            code: 2,
        };
    }

    const fileArgs = rest.slice(1);
    const multiFile = fileArgs.length > 1 || recursive;
    const grepFlags = {
        n: lineNumbers,
        v: invert,
        l: filenamesOnly,
        c: countOnly,
        H: multiFile || flags.has("H"),
    };

    if (recursive) {
        const targets = fileArgs.length > 0 ? fileArgs : ["."];
        const results: string[] = [];
        for (const t of targets) {
            try {
                const stat = fs.statSync(t);
                if (stat.isDirectory()) {
                    results.push(...grepRecursive(t, re, grepFlags, t));
                } else {
                    const { lines } = grepFile(t, re, grepFlags, t);
                    results.push(...lines);
                }
            } catch {
                // skip inaccessible paths
            }
        }
        if (results.length === 0) return { stdout: "", stderr: "", code: 1 };
        return { stdout: `${results.join("\n")}\n`, stderr: "", code: 0 };
    }

    if (fileArgs.length > 0) {
        const results: string[] = [];
        let anyMatch = false;
        for (const f of fileArgs) {
            const { lines, matched } = grepFile(f, re, grepFlags, f);
            results.push(...lines);
            if (matched) anyMatch = true;
        }
        if (!anyMatch) return { stdout: "", stderr: "", code: 1 };
        return { stdout: `${results.join("\n")}\n`, stderr: "", code: 0 };
    }

    if (stdin === null) {
        return {
            stdout: "",
            stderr: "grep: no input files and no piped input",
            code: 2,
        };
    }

    const lines = stdin.split("\n");
    const results: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const hit = re.test(lines[i]!);
        if (hit !== invert) {
            const prefix = lineNumbers ? `${i + 1}:` : "";
            results.push(`${prefix}${lines[i]}`);
        }
    }

    if (countOnly) {
        return {
            stdout: `${results.length}\n`,
            stderr: "",
            code: results.length === 0 ? 1 : 0,
        };
    }
    if (results.length === 0) return { stdout: "", stderr: "", code: 1 };
    return { stdout: `${results.join("\n")}\n`, stderr: "", code: 0 };
}

function cmdWc(args: string[], stdin: string | null): ShellResult {
    const { flags, rest } = parseFlags(args, "lwc");
    if (rest.length > 0 && rest[0]?.startsWith("UNKNOWN_FLAG:")) {
        const flag = rest[0]?.split(":")[1];
        return {
            stdout: "",
            stderr: `wc: unknown flag: -${flag}. Supported flags: -l, -w, -c`,
            code: 2,
        };
    }

    const showAll = flags.size === 0;

    try {
        const content =
            rest.length > 0
                ? rest.map((f) => fs.readFileSync(f, "utf8")).join("")
                : (stdin ?? "");

        const lineCount =
            content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
        const wordCount = content
            .split(/\s+/)
            .filter((w) => w.length > 0).length;
        const charCount = content.length;

        const parts: number[] = [];
        if (showAll || flags.has("l")) parts.push(lineCount);
        if (showAll || flags.has("w")) parts.push(wordCount);
        if (showAll || flags.has("c")) parts.push(charCount);

        return {
            stdout: `${parts.map((p) => String(p).padStart(8)).join("")}\n`,
            stderr: "",
            code: 0,
        };
    } catch (e) {
        return {
            stdout: "",
            stderr: `wc: ${e instanceof Error ? e.message : String(e)}`,
            code: 1,
        };
    }
}

function cmdFind(args: string[], _stdin: string | null): ShellResult {
    let startDir = ".";
    let namePattern: string | null = null;
    let typeFilter: string | null = null;
    let maxDepth = Infinity;

    const positional: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-name" && i + 1 < args.length) {
            namePattern = args[++i]!;
        } else if (a === "-type" && i + 1 < args.length) {
            typeFilter = args[++i]!;
        } else if (a === "-maxdepth" && i + 1 < args.length) {
            maxDepth = parseInt(args[++i]!, 10);
        } else if (!a.startsWith("-")) {
            positional.push(a);
        }
    }

    if (positional.length > 0) startDir = positional[0]!;

    try {
        const allFiles = shell.find(startDir);
        const results = allFiles.filter((f: string) => {
            const rel = path.relative(startDir, f);
            const depth = rel === "" ? 0 : rel.split(path.sep).length;
            if (depth > maxDepth) return false;
            if (depth === 0) return false;

            const basename = path.basename(f);
            if (basename === ".git" || f.includes("/.git/")) return false;
            if (basename === "node_modules" || f.includes("/node_modules/"))
                return false;

            if (namePattern && !globMatch(namePattern, basename)) return false;

            if (typeFilter) {
                try {
                    const stat = fs.statSync(f);
                    if (typeFilter === "f" && !stat.isFile()) return false;
                    if (typeFilter === "d" && !stat.isDirectory()) return false;
                } catch {
                    return false;
                }
            }
            return true;
        });

        return {
            stdout: results.join("\n") + (results.length > 0 ? "\n" : ""),
            stderr: "",
            code: 0,
        };
    } catch (e) {
        return {
            stdout: "",
            stderr: `find: ${e instanceof Error ? e.message : String(e)}`,
            code: 1,
        };
    }
}

function parseSedExpr(
    expr: string,
): { re: RegExp; replacement: string } | null {
    const m = expr.match(/^s(.)(.+?)\1(.*?)\1([gimsuy]*)$/);
    if (!m) return null;
    try {
        return { re: new RegExp(m[2]!, m[4] || undefined), replacement: m[3]! };
    } catch {
        return null;
    }
}

function cmdSed(args: string[], pipedValue: string | null): ShellResult {
    let inPlace = false;
    let expr: string | null = null;
    const fileArgs: string[] = [];

    for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-i") {
            inPlace = true;
        } else if (a === "-e" && i + 1 < args.length) {
            expr = args[++i]!;
        } else if (!expr) {
            expr = a;
        } else {
            fileArgs.push(a);
        }
    }

    if (!expr) {
        return {
            stdout: "",
            stderr: "sed: no expression provided. Use s/pattern/replacement/[flags] syntax.",
            code: 1,
        };
    }

    const parsed = parseSedExpr(expr);
    if (!parsed) {
        return {
            stdout: "",
            stderr: `sed: invalid or unsupported expression: '${expr}'. Only s/pattern/replacement/[flags] is supported.`,
            code: 1,
        };
    }

    const sedArgs: unknown[] = [];
    if (inPlace) sedArgs.push("-i");
    sedArgs.push(parsed.re, parsed.replacement);

    if (fileArgs.length > 0) {
        sedArgs.push(...fileArgs);
    } else if (pipedValue !== null) {
        const shellStr = new shell.ShellString(pipedValue);
        const pipedSed = (shellStr as unknown as Record<string, Function>).sed;
        if (typeof pipedSed === "function") {
            return toResult(pipedSed(...sedArgs));
        }
    }

    return toResult(
        shell.sed(...(sedArgs as [string, RegExp, string, ...string[]])),
    );
}

function cmdXargs(args: string[], stdin: string | null): ShellResult {
    if (args.length === 0) {
        return { stdout: "", stderr: "xargs: no command specified", code: 1 };
    }

    const subCmd = args[0]!;
    const subArgs = args.slice(1);

    if (!ALLOWED_COMMANDS.has(subCmd)) {
        return {
            stdout: "",
            stderr: `xargs: command not allowed: ${subCmd}. Allowed commands: ${Array.from(ALLOWED_COMMANDS).join(", ")}`,
            code: 1,
        };
    }

    const inputLines = (stdin ?? "").split("\n").filter((l) => l.length > 0);
    const allArgs = [...subArgs, ...inputLines];

    const customFn = CUSTOM_COMMANDS[subCmd];
    if (customFn) {
        return customFn(allArgs, null);
    }

    const shellFn = (shell as Record<string, unknown>)[subCmd];
    if (typeof shellFn !== "function") {
        return {
            stdout: "",
            stderr: `xargs: unknown command: ${subCmd}`,
            code: 127,
        };
    }
    return toResult(
        (shellFn as (...a: string[]) => ReturnType<typeof shell.cat>)(
            ...allArgs,
        ),
    );
}

function normalizeArgs(cmd: string, args: string[]): string[] {
    if ((cmd === "head" || cmd === "tail") && args.length > 0) {
        const first = args[0]!;
        const m = first.match(/^-(\d+)$/);
        if (m) {
            return ["-n", m[1]!, ...args.slice(1)];
        }
    }
    return args;
}

const CUSTOM_COMMANDS: Record<
    string,
    (args: string[], stdin: string | null) => ShellResult
> = {
    wc: cmdWc,
    find: cmdFind,
    sed: cmdSed,
    grep: cmdGrep,
    xargs: cmdXargs,
};

function executeStage(stage: Stage, pipedValue: string | null): ShellResult {
    const { cmd } = stage;
    const args = normalizeArgs(cmd, stage.args);

    const customFn = CUSTOM_COMMANDS[cmd];
    if (customFn) {
        return customFn(args, pipedValue);
    }

    const shellFn = (shell as Record<string, unknown>)[cmd];
    if (typeof shellFn !== "function") {
        return { stdout: "", stderr: `Unknown command: ${cmd}`, code: 127 };
    }

    if (pipedValue !== null) {
        const shellStr = new shell.ShellString(pipedValue);
        const pipedFn = (shellStr as unknown as Record<string, unknown>)[cmd];
        if (typeof pipedFn === "function") {
            const ret = (
                pipedFn as (...a: string[]) => ReturnType<typeof shell.cat>
            )(...args);
            return toResult(ret);
        }
    }

    const ret = (shellFn as (...a: string[]) => ReturnType<typeof shell.cat>)(
        ...args,
    );
    return toResult(ret);
}

export function runPipeline(
    command: string,
    cwd: string,
    maxOutputChars: number = 100000,
    readOnly: boolean = false,
): { stdout: string; stderr: string; exitCode: number; truncated: boolean } {
    const allowedCommands = readOnly
        ? READ_ONLY_ALLOWED_COMMANDS
        : ALLOWED_COMMANDS;
    const parsed = parseCommand(command, cwd, allowedCommands);
    if ("error" in parsed) {
        return {
            stdout: "",
            stderr: parsed.error,
            exitCode: 2,
            truncated: false,
        };
    }

    if (readOnly && parsed.redirect) {
        return {
            stdout: "",
            stderr: "Output redirection is not allowed in read-only mode",
            exitCode: 2,
            truncated: false,
        };
    }

    const prevDir = shell.pwd().toString();
    const absDir = path.isAbsolute(cwd) ? cwd : path.resolve(prevDir, cwd);
    shell.cd(absDir);
    shell.config.silent = true;

    try {
        let pipedValue: string | null = null;
        let lastResult: ShellResult = { stdout: "", stderr: "", code: 0 };
        const allStderr: string[] = [];

        for (const stage of parsed.stages) {
            lastResult = executeStage(stage, pipedValue);
            if (lastResult.stderr) allStderr.push(lastResult.stderr);
            pipedValue = lastResult.stdout;
            if (lastResult.code !== 0) break;
        }

        if (parsed.redirect && lastResult.code === 0) {
            const file = parsed.redirect.file;
            const absFile = path.isAbsolute(file)
                ? file
                : path.resolve(absDir, file);
            if (parsed.redirect.op === ">") {
                fs.writeFileSync(absFile, lastResult.stdout, "utf8");
            } else {
                fs.appendFileSync(absFile, lastResult.stdout, "utf8");
            }
            lastResult.stdout = "";
        }

        let truncated = false;
        let stdout = lastResult.stdout;
        if (stdout.length > maxOutputChars) {
            stdout = stdout.slice(0, maxOutputChars);
            truncated = true;
        }

        return {
            stdout,
            stderr: allStderr.join("\n"),
            exitCode: lastResult.code,
            truncated,
        };
    } finally {
        shell.cd(prevDir);
    }
}
