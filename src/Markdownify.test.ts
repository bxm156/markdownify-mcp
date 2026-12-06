import {
  expect,
  test,
  describe,
  mock,
  spyOn,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "bun:test";
import {
  Markdownify,
  MarkdownResult,
  _processKillTestHooks,
  killActiveTools,
  killProcessTree,
} from "./Markdownify";
import { download } from "./download";
import {
  _fileAccessTestHooks,
  MAX_LOCAL_FILE_BYTES,
  resolveMarkitdownPath,
} from "./utils";
import { execFileSync, spawn } from "child_process";
import { isRunning, killQuietly, waitUntil } from "./test-helpers";
import dns from "node:dns";
import fs from "fs";
import path from "path";
import os from "os";

const sampleDataDir = path.join(__dirname, "sample-data");

// Markdownify writes its output under os.tmpdir(). Point TMPDIR at a private
// directory for this file so tests never see or delete files from other
// processes, then remove only that directory afterwards.
const tempVariables = ["TMPDIR", "TEMP", "TMP"] as const;
const originalTemp = Object.fromEntries(tempVariables.map(key => [key, process.env[key]]));
let tempDir: string;

// Network-dependent tests (git clones) only run when MD_TEST_NETWORK=1.
const networkTest = test.skipIf(process.env.MD_TEST_NETWORK !== "1");

// Tests that need the real converter are skipped where markitdown is not
// installed (the macOS and Windows CI jobs). Only the executable's presence
// is checked: starting Python just to ask its version takes seconds.
const markitdownBin = resolveMarkitdownPath(path.resolve(__dirname, ".."));
const hasMarkitdown = path.isAbsolute(markitdownBin)
  ? fs.existsSync(markitdownBin)
  : Bun.which(markitdownBin) !== null;
const converterTest = test.skipIf(!hasMarkitdown);

// Symlink and FIFO tests need POSIX semantics: on Windows creating a symlink
// needs a privilege, there is no O_NOFOLLOW, and a directory that holds an
// open file cannot be renamed.
const posixOnly = test.skipIf(process.platform === "win32");

beforeAll(() => {
  // Ensure the sample data directory exists
  if (!fs.existsSync(sampleDataDir)) {
    throw new Error("Sample data directory not found");
  }
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "markdownify-test-"));
  for (const key of tempVariables) process.env[key] = tempDir;
});

afterAll(() => {
  for (const key of tempVariables) {
    if (originalTemp[key] === undefined) delete process.env[key];
    else process.env[key] = originalTemp[key];
  }
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("converter temporary files use the private suite directory", () => {
  expect(path.resolve(os.tmpdir())).toBe(path.resolve(tempDir));
  for (const key of tempVariables) expect(process.env[key]).toBe(tempDir);
});

converterTest("Markdownify.toMarkdown converts PDF file to Markdown", async () => {
  const pdfPath = path.join(sampleDataDir, "test.pdf");
  const result = await Markdownify.toMarkdown({ filePath: pdfPath });

  expect(result).toBeDefined();
  expect(result.text).toContain("Test PDF content");
});

converterTest("Markdownify.toMarkdown converts DOCX file to Markdown", async () => {
  const docxPath = path.join(sampleDataDir, "test.docx");
  const result = await Markdownify.toMarkdown({ filePath: docxPath });

  // Real Word document (see sample-data/README.md): heading styles, a table and body text.
  expect(result.text).toContain("AutoGen: Enabling Next-Gen LLM Applications via Multi-Agent Conversation");
  expect(result.text).toMatch(/^# Abstract$/m);
  expect(result.text).toMatch(/^# Introduction$/m);
  expect(result.text).toMatch(/^## d666f1f7-46cb-42bd-9a39-9a39cf2a509f$/m);
  expect(result.text).toMatch(/^\|.*49e168b7-d2ae-407f-a055-2167576f39a1.*\|$/m);
});

converterTest("Markdownify.toMarkdown converts XLSX file to Markdown", async () => {
  const xlsxPath = path.join(sampleDataDir, "test.xlsx");
  const result = await Markdownify.toMarkdown({ filePath: xlsxPath });

  // Real workbook with two sheets: each becomes a heading and a Markdown table.
  expect(result.text).toMatch(/^## Sheet1$/m);
  expect(result.text).toMatch(/^\| Alpha \| Beta \| Gamma \| Delta \|$/m);
  expect(result.text).toMatch(/^\|( --- \|){4}$/m);
  expect(result.text).toContain("6ff4173b-42a5-4784-9b19-f49caff4d93d");
  expect(result.text).toMatch(/^## 09060124-b5e7-4717-9d07-3c046eb$/m);
  expect(result.text).toMatch(/^\| ColA \| ColB \| ColC \| ColD \|$/m);
  expect(result.text).toContain("affc7dad-52dc-4b98-9b5d-51e65d8a8ad0");
});

converterTest("Markdownify.toMarkdown converts PPTX file to Markdown", async () => {
  const pptxPath = path.join(sampleDataDir, "test.pptx");
  const result = await Markdownify.toMarkdown({ filePath: pptxPath });

  // Real deck: slide markers, titles, a table, a chart and grouped shapes.
  expect(result.text).toContain("<!-- Slide number: 1 -->");
  expect(result.text).toMatch(/^# AutoGen: Enabling Next-Gen LLM Applications via Multi-Agent Conversation$/m);
  expect(result.text).toMatch(/^# 2cdda5c8-e50e-4db4-b5f0-9722a649f455$/m);
  expect(result.text).toMatch(/^\|.*1b92870d-e3b5-4e65-8153-919f4ff45592.*\|$/m);
  expect(result.text).toMatch(/^### Chart: a3f6004b-6f4f-4ea8-bee3-3741f4dc385f$/m);
  expect(result.text).toContain("A Nested Shape");
  expect(result.text.match(/<!-- Slide number: \d+ -->/g)?.length).toBeGreaterThanOrEqual(5);
});

converterTest("Markdownify.toMarkdown converts image file to Markdown", async () => {
  const imagePath = path.join(sampleDataDir, "test.jpg");
  const result = await Markdownify.toMarkdown({ filePath: imagePath });

  // A real JPEG: markitdown returns only whitespace for images without exiftool or an LLM vision config
  expect(result.text.trim()).toBe("");
});

converterTest("Markdownify.toMarkdown converts URL content to Markdown", async () => {
  const testUrl = "https://example.com";
  const html = "<h1>Example Domain</h1>";
  const mockFetch = mock(() => Promise.resolve(new Response(html)));
  const original = download.fetch;
  download.fetch = mockFetch as any;
  const lookupSpy = spyOn(dns.promises, "lookup").mockResolvedValue([
    { address: "93.184.215.14", family: 4 },
  ] as any);

  try {
    const result = await Markdownify.toMarkdown({ url: testUrl });

    expect(result).toBeDefined();
    expect(result.text).toContain("# Example Domain");
  } finally {
    download.fetch = original;
    lookupSpy.mockRestore();
  }
});

describe("Markdownify.safeFetch", () => {
  const safeFetch = (url: string) => Markdownify["safeFetch"](url);
  let lookupSpy: ReturnType<typeof spyOn>;
  let originalFetch: typeof download.fetch;

  // Install a fresh fetch stub per test (rather than spying on whatever an
  // earlier test left in global.fetch) and put the previous one back after.
  const stubFetch = (impl: (url: string) => Promise<Response>) => {
    const stub = mock(impl);
    download.fetch = stub as unknown as typeof download.fetch;
    return stub;
  };

  beforeEach(() => {
    originalFetch = download.fetch;
    lookupSpy = spyOn(dns.promises, "lookup").mockResolvedValue([
      { address: "93.184.215.14", family: 4 },
    ] as any);
  });

  afterEach(() => {
    download.fetch = originalFetch;
    lookupSpy.mockRestore();
  });

  const redirect = (location?: string) =>
    new Response(null, {
      status: 302,
      headers: location ? { location } : {},
    });

  test("rejects a redirect to the cloud metadata address", async () => {
    const fetchStub = stubFetch(async () =>
      redirect("http://169.254.169.254/latest/meta-data/"),
    );
    await expect(safeFetch("https://example.com/")).rejects.toThrow(
      "potentially dangerous",
    );
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  test("follows up to 10 redirects", async () => {
    let calls = 0;
    const fetchStub = stubFetch(async () =>
      ++calls <= 10 ? redirect(`/hop-${calls}`) : new Response("ok"),
    );
    const response = await safeFetch("https://example.com/");
    expect(await response.text()).toBe("ok");
    expect(fetchStub).toHaveBeenCalledTimes(11);
  });

  test("gives up after too many redirects", async () => {
    const fetchStub = stubFetch(async () => redirect("/again"));
    await expect(safeFetch("https://example.com/")).rejects.toThrow(
      "Too many redirects",
    );
    expect(fetchStub).toHaveBeenCalledTimes(11);
  });

  test("resolves a relative Location against the current URL", async () => {
    const fetchStub = stubFetch(async (url) =>
      url === "https://example.com/a/b"
        ? redirect("../c?x=1")
        : new Response("done"),
    );
    await safeFetch("https://example.com/a/b");
    expect(fetchStub.mock.calls.map((call) => call[0])).toEqual([
      "https://example.com/a/b",
      "https://example.com/c?x=1",
    ]);
  });

  test("returns a 3xx response without a Location header as-is", async () => {
    stubFetch(async () => redirect());
    const response = await safeFetch("https://example.com/");
    expect(response.status).toBe(302);
  });

  test("throws on an HTTP error status", async () => {
    stubFetch(
      async () =>
        new Response("boom", {
          status: 500,
          statusText: "Internal Server Error",
        }),
    );
    await expect(safeFetch("https://example.com/")).rejects.toThrow(
      "failed with HTTP 500 Internal Server Error",
    );
  });

  test("does not echo a redirect target's query string in HTTP errors", async () => {
    stubFetch(async (url) =>
      url === "https://example.com/file"
        ? redirect("https://bucket.example.com/f.pdf?X-Amz-Signature=secret")
        : new Response("denied", { status: 403, statusText: "Forbidden" }),
    );
    const error = await safeFetch("https://example.com/file").catch(
      (e: Error) => e,
    );
    expect((error as Error).message).toBe(
      "Fetching https://bucket.example.com/f.pdf failed with HTTP 403 Forbidden",
    );
  });

  test("rejects a redirect to a URL with embedded credentials", async () => {
    stubFetch(async () => redirect("https://admin:pw@example.com/"));
    await expect(safeFetch("https://example.com/")).rejects.toThrow(
      "URLs with embedded credentials are not allowed.",
    );
  });

  test("passes validated addresses and a deadline to the pinned transport", async () => {
    const fetchStub = stubFetch(async () => new Response("ok"));
    await safeFetch("https://example.com/");
    const args = fetchStub.mock.calls[0] as unknown[];
    expect(args[1]).toEqual([{ address: "93.184.215.14", family: 4 }]);
    expect(args[2]).toBeInstanceOf(AbortSignal);
    expect(lookupSpy).toHaveBeenCalledTimes(1);
  });
  test("hung DNS lookup stops at the whole-exchange deadline without connecting", async () => {
    lookupSpy.mockImplementation(() => new Promise(() => {}));
    const fetchStub = stubFetch(async () => new Response("unexpected"));
    const start = performance.now();
    await expect(Markdownify["safeFetch"]("https://example.com", 10, 20)).rejects.toThrow();
    expect(performance.now() - start).toBeLessThan(1000);
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe("Markdownify.readBodyWithLimit", () => {
  const readBodyWithLimit = (response: Response, maxBytes?: number) =>
    Markdownify["readBodyWithLimit"](response, maxBytes);

  test("returns the body when it fits", async () => {
    const body = await readBodyWithLimit(new Response("hello"), 5);
    expect(body.toString()).toBe("hello");
  });

  test("rejects a declared Content-Length over the limit", async () => {
    const response = new Response("x", {
      headers: { "content-length": String(51 * 1024 * 1024) },
    });
    await expect(readBodyWithLimit(response)).rejects.toThrow(
      "download limit",
    );
  });

  test("aborts a streamed body once it passes the limit", async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(4));
      },
    });
    await expect(readBodyWithLimit(new Response(stream), 10)).rejects.toThrow(
      "download limit",
    );
    expect(pulls).toBeLessThan(10);
  });
});

test("Markdownify.get retrieves existing Markdown file", async () => {
  const mdContent = "# Test Markdown\nThis is a test.";
  const tempFilePath = path.join(tempDir, "test_get.md");
  fs.writeFileSync(tempFilePath, mdContent);

  const result = await Markdownify.get({ filePath: tempFilePath });

  expect(result).toBeDefined();
  expect(result.path).toBe(tempFilePath);
  expect(result.text).toBe(mdContent);

  fs.unlinkSync(tempFilePath);
});

test("Markdownify.toMarkdown throws error for non-existent file", async () => {
  const nonExistentPath = path.join(sampleDataDir, "non_existent.pdf");
  await expect(
    Markdownify.toMarkdown({ filePath: nonExistentPath }),
  ).rejects.toThrow();
});

test("Markdownify.toMarkdown throws error when neither filePath nor url is provided", async () => {
  await expect(Markdownify.toMarkdown({})).rejects.toThrow(
    "Either filePath or url must be provided",
  );
});

test("Markdownify.get throws error for non-existent file", async () => {
  const nonExistentPath = path.join(sampleDataDir, "non_existent.md");
  await expect(Markdownify.get({ filePath: nonExistentPath })).rejects.toThrow(
    "File does not exist",
  );
});

describe("Markdownify.get with a ~ path", () => {
  let home: string;
  let homedirSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mdfy-home-"));
    // Bun caches os.homedir() at startup, so stub it rather than setting HOME.
    homedirSpy = spyOn(os, "homedir").mockReturnValue(home);
  });

  afterEach(() => {
    homedirSpy.mockRestore();
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("reads a Markdown file under the home directory", async () => {
    fs.writeFileSync(path.join(home, "n.md"), "# Notes");
    const result = await Markdownify.get({ filePath: "~/n.md" });
    expect(result.text).toBe("# Notes");
    expect(result.path).toBe("~/n.md");
  });

  test("rejects a non-Markdown file before touching the filesystem", async () => {
    const existsSpy = spyOn(fs, "existsSync");
    try {
      await expect(Markdownify.get({ filePath: "~/x.txt" })).rejects.toThrow(
        "Required file is not a Markdown file.",
      );
      expect(existsSpy).not.toHaveBeenCalled();
    } finally {
      existsSpy.mockRestore();
    }
  });

  test("accepts an upper-case Markdown extension", async () => {
    fs.writeFileSync(path.join(home, "UPPER.MD"), "# Upper");
    const result = await Markdownify.get({ filePath: "~/UPPER.MD" });
    expect(result.text).toBe("# Upper");
  });

  test("reports a missing file", async () => {
    await expect(Markdownify.get({ filePath: "~/missing.md" })).rejects.toThrow(
      "File does not exist",
    );
  });
});

test("Markdownify.toMarkdown explains a missing markitdown executable", async () => {
  const saved = process.env.MARKITDOWN_PATH;
  process.env.MARKITDOWN_PATH = path.join(tempDir, "no-such-markitdown");
  try {
    await expect(
      Markdownify.toMarkdown({ filePath: path.join(sampleDataDir, "test.pdf") }),
    ).rejects.toThrow("markitdown executable not found");
  } finally {
    if (saved === undefined) delete process.env.MARKITDOWN_PATH;
    else process.env.MARKITDOWN_PATH = saved;
  }
});

test("Markdownify.toMarkdown's missing-markitdown hint names the platform's pip and the pinned version", async () => {
  const saved = process.env.MARKITDOWN_PATH;
  process.env.MARKITDOWN_PATH = path.join(tempDir, "no-such-markitdown");
  try {
    const error = await Markdownify.toMarkdown({
      filePath: path.join(sampleDataDir, "test.pdf"),
    }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('"markitdown[all]==0.1.5"');
    if (process.platform === "win32") {
      expect(message).toContain(".venv\\Scripts\\pip install");
    } else {
      expect(message).toContain("python3 -m venv .venv && .venv/bin/pip install");
    }
  } finally {
    if (saved === undefined) delete process.env.MARKITDOWN_PATH;
    else process.env.MARKITDOWN_PATH = saved;
  }
});

test("Markdownify.toMarkdown error messages have a single prefix", async () => {
  const markitdownSpy = spyOn(Markdownify as any, "_markitdown").mockRejectedValue(
    new Error("boom"),
  );
  try {
    const error = await Markdownify.toMarkdown({
      filePath: path.join(sampleDataDir, "test.pdf"),
    }).catch((e: Error) => e);
    expect((error as Error).message).toBe("Processing to Markdown failed: boom");
    expect((error as Error).message).not.toMatch(/^Error/);
  } finally {
    markitdownSpy.mockRestore();
  }
});

// Stub executables are shell scripts, so these tests need POSIX.
describe.skipIf(process.platform === "win32")("external tool stubs", () => {
  const savedEnv = {
    MARKITDOWN_PATH: process.env.MARKITDOWN_PATH,
    REPOMIX_PATH: process.env.REPOMIX_PATH,
    MD_CONVERTER_TIMEOUT_MS: process.env.MD_CONVERTER_TIMEOUT_MS,
    MD_GIT_HOSTS: process.env.MD_GIT_HOSTS,
  };
  let dir: string;
  let lookupSpy: ReturnType<typeof spyOn>;

  /** Writes an executable stub that records its arguments, then runs `body`. */
  function stub(name: string, body: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(
      file,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${path.join(dir, `${name}.args`)}"\n${body}\n`,
      { mode: 0o755 },
    );
    return file;
  }
  const ran = (name: string) => fs.existsSync(path.join(dir, `${name}.args`));
  const argsOf = (name: string) =>
    fs.readFileSync(path.join(dir, `${name}.args`), "utf-8").trimEnd().split("\n");

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mdfy-stubs-"));
    delete process.env.MD_CONVERTER_TIMEOUT_MS;
    delete process.env.MD_GIT_HOSTS;
    // Keep repository host checks offline.
    lookupSpy = spyOn(dns.promises, "lookup").mockResolvedValue([
      { address: "140.82.112.3", family: 4 },
    ] as any);
  });

  afterEach(() => {
    lookupSpy.mockRestore();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("Markdownify.fromRepo reports empty repomix output", async () => {
    process.env.REPOMIX_PATH = stub("repomix", "exit 0");
    await expect(
      Markdownify.fromRepo({ repoUrl: "octocat/Hello-World" }),
    ).rejects.toThrow("repomix produced no output");
    expect(lookupSpy).toHaveBeenCalledWith("github.com", expect.anything());
  });

  test("Markdownify.fromRepo passes a valid branch to repomix", async () => {
    process.env.REPOMIX_PATH = stub("repomix", "echo packed");
    const result = await Markdownify.fromRepo({
      repoUrl: "octocat/Hello-World",
      branch: "feature/x-1",
      compress: true,
    });
    expect(result.text).toBe("packed\n");
    expect(argsOf("repomix")).toEqual([
      "--remote",
      "octocat/Hello-World",
      "--style",
      "markdown",
      "--stdout",
      "--quiet",
      "--remote-branch",
      "feature/x-1",
      "--compress",
    ]);
  });

  for (const branch of ["--upload-pack=touch /tmp/pwned", "-x", "a b", "a..b", "a@{1}"]) {
    test(`Markdownify.fromRepo refuses branch ${JSON.stringify(branch)} before running repomix`, async () => {
      process.env.REPOMIX_PATH = stub("repomix", "echo packed");
      await expect(
        Markdownify.fromRepo({ repoUrl: "octocat/Hello-World", branch }),
      ).rejects.toThrow("Invalid git ref: Branch");
      expect(ran("repomix")).toBe(false);
      expect(lookupSpy).not.toHaveBeenCalled();
    });
  }

  for (const repoUrl of [
    "https://169.254.169.254/latest/meta-data",
    "http://127.0.0.1/a/b",
    "git@10.0.0.1:a/b.git",
    "https://git.example.com/a/b",
    "https://github.com/a/b/tree/--upload-pack=x",
  ]) {
    test(`Markdownify.fromRepo refuses ${repoUrl} before running repomix`, async () => {
      process.env.REPOMIX_PATH = stub("repomix", "echo packed");
      await expect(Markdownify.fromRepo({ repoUrl })).rejects.toThrow();
      expect(ran("repomix")).toBe(false);
    });
  }

  test("Markdownify.fromRepo refuses an allowlisted host with a private address before running repomix", async () => {
    process.env.REPOMIX_PATH = stub("repomix", "echo packed");
    lookupSpy.mockResolvedValue([{ address: "127.0.0.1", family: 4 }] as any);
    await expect(
      Markdownify.fromRepo({ repoUrl: "octocat/Hello-World" }),
    ).rejects.toThrow('Repository host "github.com" resolves to a loopback');
    expect(ran("repomix")).toBe(false);
  });

  test("Markdownify.fromRepo kills a repomix run that exceeds the timeout", async () => {
    process.env.REPOMIX_PATH = stub("repomix", "exec sleep 30");
    await expect(
      Markdownify.fromRepo({ repoUrl: "octocat/Hello-World", timeoutMs: 200 }),
    ).rejects.toThrow("repomix timed out after 200 ms");
  });

  test("Markdownify.toMarkdown kills a markitdown run that exceeds the timeout", async () => {
    process.env.MARKITDOWN_PATH = stub("markitdown", "exec sleep 30");
    await expect(
      Markdownify.toMarkdown({
        filePath: path.join(sampleDataDir, "test.pdf"),
        timeoutMs: 200,
      }),
    ).rejects.toThrow(
      "Processing to Markdown failed: markitdown timed out after 200 ms",
    );
    expect(ran("markitdown")).toBe(true);
  });

  test("MD_CONVERTER_TIMEOUT_MS sets the default limit", async () => {
    process.env.MARKITDOWN_PATH = stub("markitdown", "exec sleep 30");
    process.env.MD_CONVERTER_TIMEOUT_MS = "150";
    await expect(
      Markdownify.toMarkdown({ filePath: path.join(sampleDataDir, "test.pdf") }),
    ).rejects.toThrow("markitdown timed out after 150 ms");
  });

  test("a converter that exits in time is not reported as timed out", async () => {
    process.env.MARKITDOWN_PATH = stub("markitdown", "echo '# Converted'");
    const result = await Markdownify.toMarkdown({
      filePath: path.join(sampleDataDir, "test.pdf"),
      timeoutMs: 60_000,
    });
    expect(result.text).toBe("# Converted\n");
  });

  /**
   * A stub body that starts a grandchild `sleep`, records both PIDs and
   * waits, holding stdout open like a converter's own child processes.
   */
  const spawnsGrandchild = () =>
    `sleep 30 &\necho $! > "${path.join(dir, "grandchild.pid")}"\n` +
    `echo $$ > "${path.join(dir, "child.pid")}"\nwait`;
  const recordedPid = (name: string) =>
    Number(fs.readFileSync(path.join(dir, `${name}.pid`), "utf-8").trim());

  /** Runs `run`, which must time out, then checks the stub and its grandchild are dead. */
  async function expectTreeKilled(run: () => Promise<unknown>, message: string) {
    let pids: number[] = [];
    try {
      await expect(run()).rejects.toThrow(message);
      pids = [recordedPid("child"), recordedPid("grandchild")];
      for (const pid of pids) {
        await waitUntil(() => !isRunning(pid), `process ${pid} to exit`);
      }
    } finally {
      // Do not leak a 30-second sleep when an assertion fails.
      killQuietly(pids);
    }
  }

  test("a repomix timeout kills the processes repomix started", async () => {
    process.env.REPOMIX_PATH = stub("repomix", spawnsGrandchild());
    await expectTreeKilled(
      () => Markdownify.fromRepo({ repoUrl: "octocat/Hello-World", timeoutMs: 500 }),
      "repomix timed out after 500 ms",
    );
  });

  test("a markitdown timeout kills the processes markitdown started", async () => {
    process.env.MARKITDOWN_PATH = stub("markitdown", spawnsGrandchild());
    await expectTreeKilled(
      () => Markdownify.toMarkdown({ filePath: path.join(sampleDataDir, "test.pdf"), timeoutMs: 500 }),
      "markitdown timed out after 500 ms",
    );
  });

  test("killActiveTools kills a running converter and the processes it started", async () => {
    process.env.MARKITDOWN_PATH = stub("markitdown", spawnsGrandchild());
    let pids: number[] = [];
    try {
      const run = Markdownify.toMarkdown({
        filePath: path.join(sampleDataDir, "test.pdf"),
        timeoutMs: 60_000,
      }).catch((e: Error) => e);
      await waitUntil(() => fs.existsSync(path.join(dir, "child.pid")), "the stub to start");
      pids = [recordedPid("child"), recordedPid("grandchild")];
      expect(killActiveTools()).toBe(1);
      const error = (await run) as Error;
      expect(error.message).toStartWith("Processing to Markdown failed: Command failed");
      expect(error.message).not.toContain("timed out");
      for (const pid of pids) {
        await waitUntil(() => !isRunning(pid), `process ${pid} to exit`);
      }
      // A settled run is no longer registered.
      expect(killActiveTools()).toBe(0);
    } finally {
      killQuietly(pids);
    }
  });

  test("a finished converter is no longer registered as active", async () => {
    process.env.MARKITDOWN_PATH = stub("markitdown", "echo '# Converted'");
    await Markdownify.toMarkdown({ filePath: path.join(sampleDataDir, "test.pdf") });
    expect(killActiveTools()).toBe(0);
  });

  /** A markitdown stub that records its temp variables and leaves a file in $TMPDIR. */
  const writesTempFile = (then: string) =>
    `printf '%s\\n' "$TMPDIR" "$TEMP" "$TMP" "$MDFY_STUB_PROBE" > "${path.join(dir, "markitdown.tmp")}"\n` +
    `touch "$TMPDIR/marker"\n${then}`;

  for (const [label, body, timeoutMs] of [
    ["a successful run", "echo '# Converted'", 60_000],
    ["a run killed at its timeout", "exec sleep 30", 500],
  ] as const) {
    test(`markitdown's temp files go to the staging directory and are removed after ${label}`, async () => {
      process.env.MARKITDOWN_PATH = stub("markitdown", writesTempFile(body));
      process.env.MDFY_STUB_PROBE = "inherited";
      try {
        const outcome = await Markdownify.toMarkdown({
          filePath: path.join(sampleDataDir, "test.pdf"),
          timeoutMs,
        }).then((r) => r.text, (e: Error) => e.message);
        expect(outcome).toBe(
          timeoutMs === 500
            ? "Processing to Markdown failed: markitdown timed out after 500 ms and was stopped (MD_CONVERTER_TIMEOUT_MS sets the limit)."
            : "# Converted\n",
        );
      } finally {
        delete process.env.MDFY_STUB_PROBE;
      }
      const [tmpdir, temp, tmp, probe] = fs
        .readFileSync(path.join(dir, "markitdown.tmp"), "utf-8")
        .trimEnd()
        .split("\n");
      // The staging directory that holds the input copy, not the suite's TMPDIR.
      expect(tmpdir).toBe(path.dirname(argsOf("markitdown")[0]));
      expect(path.dirname(tmpdir)).toBe(os.tmpdir());
      expect(path.basename(tmpdir)).toStartWith("markdown_output_");
      expect([temp, tmp]).toEqual([tmpdir, tmpdir]);
      // The rest of the environment is inherited.
      expect(probe).toBe("inherited");
      expect(fs.existsSync(path.join(tmpdir, "marker"))).toBe(false);
      expect(fs.existsSync(tmpdir)).toBe(false);
    });
  }

  /** A repomix stub that clones the way repomix does: into $TMPDIR/repomix-*. */
  const fakeClone = (then: string) =>
    `printf '%s\\n' "$TMPDIR" "$TEMP" "$TMP" > "${path.join(dir, "repomix.tmp")}"\n` +
    `mkdir "$TMPDIR/repomix-abc123" && touch "$TMPDIR/repomix-abc123/marker"\n${then}`;
  const repomixTempDirs = () =>
    fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("markdownify_repomix_"));

  test("repomix runs with a private temp directory that a timeout still removes", async () => {
    process.env.REPOMIX_PATH = stub("repomix", fakeClone("exec sleep 30"));
    await expect(
      Markdownify.fromRepo({ repoUrl: "octocat/Hello-World", timeoutMs: 500 }),
    ).rejects.toThrow("repomix timed out after 500 ms");
    const [tmpdir, temp, tmp] = fs.readFileSync(path.join(dir, "repomix.tmp"), "utf-8").trimEnd().split("\n");
    expect(path.dirname(tmpdir)).toBe(os.tmpdir());
    expect(path.basename(tmpdir)).toStartWith("markdownify_repomix_");
    expect([temp, tmp]).toEqual([tmpdir, tmpdir]);
    expect(fs.existsSync(tmpdir)).toBe(false);
    expect(repomixTempDirs()).toEqual([]);
  });

  test("repomix's private temp directory is removed after a successful run", async () => {
    process.env.REPOMIX_PATH = stub("repomix", fakeClone("echo packed"));
    const result = await Markdownify.fromRepo({ repoUrl: "octocat/Hello-World" });
    expect(result.text).toBe("packed\n");
    const [tmpdir] = fs.readFileSync(path.join(dir, "repomix.tmp"), "utf-8").split("\n");
    expect(path.basename(tmpdir)).toStartWith("markdownify_repomix_");
    expect(fs.existsSync(tmpdir)).toBe(false);
    expect(repomixTempDirs()).toEqual([]);
  });

  test("a converter failure is not reported as a timeout", async () => {
    process.env.MARKITDOWN_PATH = stub("markitdown", "echo nope >&2; exit 3");
    const error = await Markdownify.toMarkdown({
      filePath: path.join(sampleDataDir, "test.pdf"),
      timeoutMs: 60_000,
    }).catch((e: Error) => e);
    expect((error as Error).message).toStartWith("Processing to Markdown failed: Command failed");
    expect((error as Error).message).not.toContain("timed out");
  });
});

// The Windows branch of killProcessTree (taskkill /T /F) cannot run on the
// Linux and macOS hosts, so it is driven through _processKillTestHooks with a
// fake taskkill and a fake child.
describe("killProcessTree on win32", () => {
  afterEach(() => {
    delete _processKillTestHooks.platform;
    delete _processKillTestHooks.taskkill;
  });

  function fakeChild(pid: number | undefined) {
    const kill = mock((_signal?: NodeJS.Signals | number) => true);
    return { child: { pid, kill } as any, kill };
  }

  test("kills the tree with taskkill /T /F and nothing else when it succeeds", () => {
    const taskkill = mock((_args: string[]) => true);
    Object.assign(_processKillTestHooks, { platform: "win32", taskkill });
    const { child, kill } = fakeChild(4242);
    killProcessTree(child);
    expect(taskkill.mock.calls).toEqual([[["/T", "/F", "/PID", "4242"]]]);
    expect(kill).not.toHaveBeenCalled();
  });

  test("falls back to killing the direct child when taskkill fails", () => {
    const taskkill = mock((_args: string[]) => false);
    Object.assign(_processKillTestHooks, { platform: "win32", taskkill });
    const { child, kill } = fakeChild(4242);
    killProcessTree(child);
    expect(taskkill).toHaveBeenCalledTimes(1);
    expect(kill.mock.calls).toEqual([["SIGKILL"]]);
  });

  test("falls back to killing the direct child when taskkill throws", () => {
    const taskkill = mock((_args: string[]): boolean => {
      throw Object.assign(new Error("spawnSync taskkill.exe ENOENT"), { code: "ENOENT" });
    });
    Object.assign(_processKillTestHooks, { platform: "win32", taskkill });
    const { child, kill } = fakeChild(4242);
    killProcessTree(child);
    expect(kill.mock.calls).toEqual([["SIGKILL"]]);
  });

  test("a child that never got a pid is only kill()ed", () => {
    const taskkill = mock((_args: string[]) => true);
    Object.assign(_processKillTestHooks, { platform: "win32", taskkill });
    const { child, kill } = fakeChild(undefined);
    killProcessTree(child);
    expect(taskkill).not.toHaveBeenCalled();
    expect(kill.mock.calls).toEqual([["SIGKILL"]]);
  });

  // The real runner, where no taskkill.exe exists: spawnSync fails, so the
  // direct child must still be killed.
  test.skipIf(process.platform === "win32")("a missing taskkill.exe still kills the direct child", async () => {
    _processKillTestHooks.platform = "win32";
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
    try {
      killProcessTree(child);
      expect(await exited).toBe("SIGKILL");
    } finally {
      killQuietly(child.pid === undefined ? [] : [child.pid]);
    }
  });
});

networkTest("Markdownify.fromRepo converts a git repo to markdown via shorthand", async () => {
  const result = await Markdownify.fromRepo({
    repoUrl: "octocat/Hello-World",
  });

  expect(result).toBeDefined();
  expect(result.text).toContain("File: README");
  expect(result.text).toContain("Hello World!");
}, 60_000);

networkTest("Markdownify.fromRepo works with full GitHub URL", async () => {
  const result = await Markdownify.fromRepo({
    repoUrl: "https://github.com/octocat/Hello-World",
  });

  expect(result).toBeDefined();
  expect(result.text).toContain("README");
}, 60_000);

networkTest("Markdownify.fromRepo supports branch parameter", async () => {
  const result = await Markdownify.fromRepo({
    repoUrl: "octocat/Hello-World",
    branch: "master",
  });

  expect(result).toBeDefined();
  expect(result.text).toContain("README");
}, 60_000);

networkTest("Markdownify.fromRepo supports compress parameter", async () => {
  const normal = await Markdownify.fromRepo({
    repoUrl: "octocat/Hello-World",
  });
  const compressed = await Markdownify.fromRepo({
    repoUrl: "octocat/Hello-World",
    compress: true,
  });

  expect(compressed).toBeDefined();
  expect(compressed.text).toBeTruthy();
  // Compressed output should differ from normal (may be shorter or structured differently)
  expect(compressed.text).not.toEqual(normal.text);
}, 120_000);

networkTest("Markdownify.fromRepo throws error for invalid repo", async () => {
  await expect(
    Markdownify.fromRepo({ repoUrl: "not-a-real-owner/not-a-real-repo-xyz" }),
  ).rejects.toThrow();
}, 30_000);

test("Markdownify.fromRepo rejects empty URL", async () => {
  await expect(
    Markdownify.fromRepo({ repoUrl: "" }),
  ).rejects.toThrow("Repository URL is required");
});

test("Markdownify.fromRepo rejects an invalid branch before checking the URL", async () => {
  const lookupSpy = spyOn(dns.promises, "lookup");
  try {
    await expect(
      Markdownify.fromRepo({ repoUrl: "octocat/Hello-World", branch: "--upload-pack=x" }),
    ).rejects.toThrow('Invalid git ref: Branch must not start with "-"');
    expect(lookupSpy).not.toHaveBeenCalled();
  } finally {
    lookupSpy.mockRestore();
  }
});

test("Markdownify.fromRepo rejects file:// URLs", async () => {
  await expect(
    Markdownify.fromRepo({ repoUrl: "file:///etc/passwd" }),
  ).rejects.toThrow("Only http: and https: repository URLs are allowed");
});

test("Markdownify.fromRepo rejects shell metacharacters in URL", async () => {
  await expect(
    Markdownify.fromRepo({ repoUrl: "owner/repo; rm -rf /" }),
  ).rejects.toThrow("Invalid repository URL or shorthand");
});

// Integration tests against diverse real repositories
// One real repository per language: its sources must come out as "## File:" sections
// whose code fences carry the right language tag.
const languageRepos = [
  { language: "TypeScript", repoUrl: "sindresorhus/is", file: "source/index.ts", fence: "typescript", manifest: "package.json" },
  { language: "Python", repoUrl: "pallets/click", file: "src/click/core.py", fence: "python", manifest: "pyproject.toml" },
  { language: "Rust", repoUrl: "BurntSushi/ripgrep", file: "crates/core/main.rs", fence: "rust", manifest: "Cargo.toml" },
  { language: "Go", repoUrl: "junegunn/fzf", file: "main.go", fence: "go", manifest: "go.mod" },
];

for (const { language, repoUrl, file, fence, manifest } of languageRepos) {
  networkTest(`Markdownify.fromRepo renders a ${language} repo (${repoUrl}) as fenced ${fence} sections`, async () => {
    const { text } = await Markdownify.fromRepo({ repoUrl });
    const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    // The source file and the manifest each get a "## File:" heading followed by a fenced block.
    expect(text).toMatch(new RegExp(`^## File: ${escaped(file)}\\n\`{3,}${escaped(fence)}\\n`, "m"));
    expect(text).toMatch(new RegExp(`^## File: ${escaped(manifest)}\\n\`{3,}`, "m"));
    // More than that one file is fenced in the repository's language.
    const fences = [...text.matchAll(/^`{3,}([A-Za-z0-9_+-]+)$/gm)].map((match) => match[1]);
    expect(fences.filter((tag) => tag === fence).length).toBeGreaterThanOrEqual(3);
  }, 120_000);
}

networkTest("Markdownify.fromRepo handles full GitLab-style HTTPS URL", async () => {
  const result = await Markdownify.fromRepo({
    repoUrl: "https://github.com/kelseyhightower/nocode",
  });

  expect(result).toBeDefined();
  expect(result.text).toContain("README");
}, 60_000);

networkTest("Markdownify.fromRepo handles a specific tag via branch param", async () => {
  const result = await Markdownify.fromRepo({
    repoUrl: "sindresorhus/is",
    branch: "v6.0.0",
  });

  expect(result).toBeDefined();
  expect(result.text).toContain("package.json");
}, 120_000);

networkTest("Markdownify.fromRepo compress works on a multi-file repo", async () => {
  const result = await Markdownify.fromRepo({
    repoUrl: "sindresorhus/is",
    compress: true,
  });

  expect(result).toBeDefined();
  expect(result.text.length).toBeGreaterThan(500);
}, 120_000);

test("Markdownify.toMarkdown handles error from _markitdown method", async () => {
  const originalMarkitdown = Markdownify["_markitdown"];
  Markdownify["_markitdown"] = mock(() => {
    throw new Error("Mocked _markitdown error");
  });

  const pdfPath = path.join(sampleDataDir, "test.pdf");
  await expect(Markdownify.toMarkdown({ filePath: pdfPath })).rejects.toThrow(
    "Processing to Markdown failed: Mocked _markitdown error",
  );

  Markdownify["_markitdown"] = originalMarkitdown;
});

describe("Markdownify.toMarkdown staging directory", () => {
  let isolatedTmp: string;
  let originalFetch: typeof download.fetch;
  let lookupSpy: ReturnType<typeof spyOn>;

  const listStaged = () => fs.readdirSync(isolatedTmp);

  beforeEach(() => {
    // A fresh, empty TMPDIR per test makes "nothing left behind" exact.
    isolatedTmp = fs.mkdtempSync(path.join(tempDir, "staging-"));
    for (const key of tempVariables) process.env[key] = isolatedTmp;
    originalFetch = download.fetch;
    lookupSpy = spyOn(dns.promises, "lookup").mockResolvedValue([
      { address: "93.184.215.14", family: 4 },
    ] as any);
  });

  afterEach(() => {
    for (const key of tempVariables) process.env[key] = tempDir;
    download.fetch = originalFetch;
    lookupSpy.mockRestore();
    fs.rmSync(isolatedTmp, { recursive: true, force: true });
  });

  converterTest("concurrent conversions get distinct inputs and outputs and leave nothing behind", async () => {
    const names = Array.from({ length: 4 }, (_, i) => `Page${i}`);
    // Hold every conversion open until all of them have staged their input,
    // so they are guaranteed to overlap (and to share a millisecond).
    let release!: () => void;
    const allStaged = new Promise<void>((resolve) => (release = resolve));
    const stagedPaths: string[] = [];
    const stagedWhileRunning: string[][] = [];

    download.fetch = mock(async (url: string) => {
      const name = new URL(url).pathname.slice(1);
      return new Response(`<h1>Heading ${name}</h1>`);
    }) as unknown as typeof download.fetch;

    const realMarkitdown = Markdownify["_markitdown"];
    const markitdownSpy = spyOn(Markdownify as any, "_markitdown").mockImplementation(
      async (inputPath: string, stagingDir: string, projectRoot: string) => {
        stagedPaths.push(inputPath);
        if (stagedPaths.length === names.length) {
          stagedWhileRunning.push(listStaged());
          release();
        }
        await allStaged;
        return realMarkitdown.call(Markdownify, inputPath, stagingDir, projectRoot);
      },
    );

    try {
      const results = await Promise.all(
        names.map((name) =>
          Markdownify.toMarkdown({ url: `https://example.com/${name}` }),
        ),
      );

      results.forEach((result, i) => {
        expect(result.text).toContain(`# Heading ${names[i]}`);
      });
      expect(new Set(stagedPaths).size).toBe(names.length);
      expect(new Set(stagedPaths.map((p) => path.dirname(p))).size).toBe(
        names.length,
      );
      expect(stagedWhileRunning[0]).toHaveLength(names.length);
      expect(listStaged()).toEqual([]);
    } finally {
      markitdownSpy.mockRestore();
    }
    // Each conversion spawns a real markitdown process; allow for slow starts.
  }, 60_000);

  test("keeps the extension inferred from the URL on the staged input", async () => {
    download.fetch = mock(
      async () => new Response("%PDF-not-really"),
    ) as unknown as typeof download.fetch;
    const markitdownSpy = spyOn(Markdownify as any, "_markitdown").mockResolvedValue("ok");
    try {
      await Markdownify.toMarkdown({ url: "https://example.com/doc.pdf" });
      const staged = markitdownSpy.mock.calls[0][0] as string;
      expect(path.extname(staged)).toBe(".pdf");
      expect(path.dirname(staged).startsWith(isolatedTmp)).toBe(true);
      expect(listStaged()).toEqual([]);
    } finally {
      markitdownSpy.mockRestore();
    }
  });

  test("removes the staging directory when the converter fails", async () => {
    download.fetch = mock(
      async () => new Response("<h1>x</h1>"),
    ) as unknown as typeof download.fetch;
    let existedDuringRun = false;
    const markitdownSpy = spyOn(Markdownify as any, "_markitdown").mockImplementation(
      async (inputPath: string) => {
        existedDuringRun = fs.existsSync(inputPath);
        throw new Error("converter exploded");
      },
    );
    try {
      await expect(
        Markdownify.toMarkdown({ url: "https://example.com/page" }),
      ).rejects.toThrow("Processing to Markdown failed: converter exploded");
      expect(existedDuringRun).toBe(true);
      expect(listStaged()).toEqual([]);
    } finally {
      markitdownSpy.mockRestore();
    }
  });

  test("leaves nothing behind when the download is too large", async () => {
    download.fetch = mock(
      async () =>
        new Response("x", {
          headers: { "content-length": String(51 * 1024 * 1024) },
        }),
    ) as unknown as typeof download.fetch;
    await expect(
      Markdownify.toMarkdown({ url: "https://example.com/big" }),
    ).rejects.toThrow("download limit");
    expect(listStaged()).toEqual([]);
  });

  converterTest("leaves nothing behind after a successful file conversion", async () => {
    const result = await Markdownify.toMarkdown({
      filePath: path.join(sampleDataDir, "test.pdf"),
    });
    expect(result.text).toContain("Test PDF content");
    expect(listStaged()).toEqual([]);
  });
});

describe("Markdownify local files", () => {
  const savedAllowed = process.env.MD_ALLOWED_PATHS;
  const savedShare = process.env.MD_SHARE_DIR;
  let isolatedTmp: string;
  let root: string;
  let allowedDir: string;
  let outsideDir: string;
  let markitdownSpy: ReturnType<typeof spyOn>;
  let staged: { path: string; content: string }[];

  const listStaged = () => fs.readdirSync(isolatedTmp);
  const SECRET = "OUTSIDE SECRET";

  beforeEach(() => {
    // Staging goes to its own empty TMPDIR so "nothing left behind" is
    // exact; fixtures live elsewhere so they never show up in it.
    isolatedTmp = fs.mkdtempSync(path.join(tempDir, "staging-"));
    for (const key of tempVariables) process.env[key] = isolatedTmp;
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(tempDir, "allowlist-")));
    allowedDir = path.join(root, "allowed");
    outsideDir = path.join(root, "outside");
    fs.mkdirSync(path.join(allowedDir, "sub"), { recursive: true });
    fs.mkdirSync(path.join(outsideDir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(allowedDir, "sub", "doc.txt"), "allowed content");
    fs.writeFileSync(path.join(outsideDir, "sub", "doc.txt"), SECRET);
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), SECRET);
    delete process.env.MD_SHARE_DIR;
    process.env.MD_ALLOWED_PATHS = allowedDir;

    // Record exactly what reaches the converter, then run the real one (or,
    // where markitdown is not installed, echo the staged bytes of the plain-text
    // fixtures; the document test needs the real converter).
    staged = [];
    const realMarkitdown = Markdownify["_markitdown"];
    markitdownSpy = spyOn(Markdownify as any, "_markitdown").mockImplementation(
      async (inputPath: string, stagingDir: string, projectRoot: string) => {
        staged.push({
          path: inputPath,
          content: fs.readFileSync(inputPath, "latin1"),
        });
        return hasMarkitdown
          ? realMarkitdown.call(Markdownify, inputPath, stagingDir, projectRoot)
          : fs.readFileSync(inputPath, "utf-8");
      },
    );
  });

  afterEach(() => {
    markitdownSpy.mockRestore();
    delete _fileAccessTestHooks.afterValidate;
    delete _fileAccessTestHooks.afterOpen;
    if (savedAllowed === undefined) delete process.env.MD_ALLOWED_PATHS;
    else process.env.MD_ALLOWED_PATHS = savedAllowed;
    if (savedShare === undefined) delete process.env.MD_SHARE_DIR;
    else process.env.MD_SHARE_DIR = savedShare;
    for (const key of tempVariables) process.env[key] = tempDir;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(isolatedTmp, { recursive: true, force: true });
  });

  const neverSawSecret = () => {
    for (const { content } of staged) expect(content).not.toContain(SECRET);
  };

  converterTest("converts an allowed regular file from a private copy and cleans it up", async () => {
    const docx = path.join(allowedDir, "report.docx");
    fs.copyFileSync(path.join(sampleDataDir, "test.docx"), docx);

    const result = await Markdownify.toMarkdown({ filePath: docx });

    expect(result.text).toMatch(/^# Abstract$/m);
    expect(staged).toHaveLength(1);
    // markitdown read a private copy (same extension), never the original path.
    expect(staged[0].path).not.toBe(docx);
    expect(path.extname(staged[0].path)).toBe(".docx");
    expect(staged[0].path.startsWith(isolatedTmp + path.sep)).toBe(true);
    expect(staged[0].content).toBe(fs.readFileSync(docx, "latin1"));
    expect(listStaged()).toEqual([]);
  }, 30_000);

  posixOnly("still accepts a symlink that resolves inside the allowed directory", async () => {
    const alias = path.join(allowedDir, "alias.txt");
    fs.symlinkSync(path.join(allowedDir, "sub", "doc.txt"), alias);
    const result = await Markdownify.toMarkdown({ filePath: alias });
    expect(result.text).toContain("allowed content");
    expect(listStaged()).toEqual([]);
  }, 30_000);

  posixOnly("final component swapped for a symlink after validation is refused", async () => {
    const target = path.join(allowedDir, "sub", "doc.txt");
    let gateReached = false;
    _fileAccessTestHooks.afterValidate = () => {
      gateReached = true;
      fs.rmSync(target);
      fs.symlinkSync(path.join(outsideDir, "secret.txt"), target);
    };

    await expect(Markdownify.toMarkdown({ filePath: target })).rejects.toThrow(
      "changed while it was being opened",
    );
    expect(gateReached).toBe(true);
    expect(markitdownSpy).not.toHaveBeenCalled();
    neverSawSecret();
    expect(listStaged()).toEqual([]);
  });

  posixOnly("ancestor directory swapped for a symlink after validation is refused", async () => {
    const target = path.join(allowedDir, "sub", "doc.txt");
    let gateReached = false;
    _fileAccessTestHooks.afterValidate = () => {
      gateReached = true;
      fs.renameSync(path.join(allowedDir, "sub"), path.join(root, "parked"));
      fs.symlinkSync(path.join(outsideDir, "sub"), path.join(allowedDir, "sub"));
    };

    await expect(Markdownify.toMarkdown({ filePath: target })).rejects.toThrow(
      "outside the allowed directories",
    );
    expect(gateReached).toBe(true);
    expect(markitdownSpy).not.toHaveBeenCalled();
    neverSawSecret();
    expect(listStaged()).toEqual([]);
  });

  posixOnly("swaps after the opened file is validated cannot change the bytes converted", async () => {
    const target = path.join(allowedDir, "sub", "doc.txt");
    _fileAccessTestHooks.afterOpen = () => {
      // Swap both the ancestor and the final component before any byte is read.
      fs.renameSync(path.join(allowedDir, "sub"), path.join(root, "parked"));
      fs.mkdirSync(path.join(allowedDir, "sub"));
      fs.symlinkSync(path.join(outsideDir, "secret.txt"), target);
    };

    const result = await Markdownify.toMarkdown({ filePath: target });

    expect(result.text).toContain("allowed content");
    expect(result.text).not.toContain(SECRET);
    neverSawSecret();
    expect(listStaged()).toEqual([]);
  }, 30_000);

  test("removes the private copy when the converter fails", async () => {
    let existedDuringRun = false;
    markitdownSpy.mockImplementation(async (inputPath: string) => {
      existedDuringRun = fs.existsSync(inputPath);
      throw new Error("converter exploded");
    });
    await expect(
      Markdownify.toMarkdown({ filePath: path.join(allowedDir, "sub", "doc.txt") }),
    ).rejects.toThrow("Processing to Markdown failed: converter exploded");
    expect(existedDuringRun).toBe(true);
    expect(listStaged()).toEqual([]);
  });

  test("refuses a directory with and without an allowlist", async () => {
    await expect(Markdownify.toMarkdown({ filePath: allowedDir })).rejects.toThrow(
      "is not a regular file",
    );
    delete process.env.MD_ALLOWED_PATHS;
    await expect(Markdownify.toMarkdown({ filePath: allowedDir })).rejects.toThrow(
      "is not a regular file",
    );
    expect(markitdownSpy).not.toHaveBeenCalled();
    expect(listStaged()).toEqual([]);
  });

  // Each local-file behaviour below must hold in both modes.
  const modes = [
    ["with an allowlist", () => {}],
    ["without an allowlist", () => delete process.env.MD_ALLOWED_PATHS],
  ] as const;

  for (const [mode, setMode] of modes) {
    posixOnly(`refuses a FIFO or device node ${mode} without opening it`, async () => {
      const fifo = path.join(allowedDir, "pipe.txt");
      const fifoMd = path.join(allowedDir, "pipe.md");
      execFileSync("mkfifo", [fifo]);
      execFileSync("mkfifo", [fifoMd]);
      // /dev/null stands in for a device node inside an allowed directory.
      process.env.MD_ALLOWED_PATHS = [allowedDir, "/dev"].join(path.delimiter);
      setMode();
      const openSpy = spyOn(fs.promises, "open");
      try {
        for (const filePath of [fifo, "/dev/null"]) {
          await expect(Markdownify.toMarkdown({ filePath })).rejects.toThrow(
            "is not a regular file",
          );
        }
        await expect(Markdownify.get({ filePath: fifoMd })).rejects.toThrow(
          "is not a regular file",
        );
        expect(openSpy).not.toHaveBeenCalled();
      } finally {
        openSpy.mockRestore();
      }
      expect(markitdownSpy).not.toHaveBeenCalled();
      expect(listStaged()).toEqual([]);
    });

    test(`toMarkdown ${mode} refuses a file over MAX_LOCAL_FILE_BYTES before copying`, async () => {
      setMode();
      const big = path.join(allowedDir, "big.pdf");
      fs.writeFileSync(big, "");
      fs.truncateSync(big, MAX_LOCAL_FILE_BYTES + 1); // sparse
      await expect(Markdownify.toMarkdown({ filePath: big })).rejects.toThrow(
        `File "${big}" exceeds the 52428800-byte (50 MiB) limit for local files.`,
      );
      expect(markitdownSpy).not.toHaveBeenCalled();
      expect(listStaged()).toEqual([]);
    });

    test(`get ${mode} refuses a Markdown file over MAX_LOCAL_FILE_BYTES`, async () => {
      setMode();
      const big = path.join(allowedDir, "big.md");
      fs.writeFileSync(big, "# big");
      fs.truncateSync(big, MAX_LOCAL_FILE_BYTES + 1); // sparse
      const readSpy = spyOn(Markdownify as any, "readOpenedText");
      try {
        await expect(Markdownify.get({ filePath: big })).rejects.toThrow(
          `File "${big}" exceeds the 52428800-byte (50 MiB) limit for local files.`,
        );
        // Refused on the fstat size, before any byte was read into memory.
        expect(readSpy).not.toHaveBeenCalled();
      } finally {
        readSpy.mockRestore();
      }
    });

    test(`converts a private copy ${mode} and cleans it up`, async () => {
      setMode();
      const doc = path.join(allowedDir, "sub", "doc.txt");
      const result = await Markdownify.toMarkdown({ filePath: doc });
      expect(result.text).toContain("allowed content");
      expect(staged).toHaveLength(1);
      expect(staged[0].path).not.toBe(doc);
      expect(path.extname(staged[0].path)).toBe(".txt");
      expect(staged[0].path.startsWith(isolatedTmp + path.sep)).toBe(true);
      expect(staged[0].content).toBe("allowed content");
      expect(listStaged()).toEqual([]);
    }, 30_000);
  }

  test("refuses a file outside the allowed directories before opening it", async () => {
    const openSpy = spyOn(fs.promises, "open");
    try {
      await expect(
        Markdownify.toMarkdown({ filePath: path.join(outsideDir, "secret.txt") }),
      ).rejects.toThrow("outside the allowed directories");
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
    }
    expect(listStaged()).toEqual([]);
  });

  test("stageOpenedFile and readOpenedText enforce the limit on the bytes read", async () => {
    const file = path.join(allowedDir, "big.md");
    fs.writeFileSync(file, "0123456789");
    const withHandle = async <T>(fn: (h: fs.promises.FileHandle) => Promise<T>) => {
      const handle = await fs.promises.open(file, "r");
      try {
        return await fn(handle);
      } finally {
        await handle.close();
      }
    };
    const stage = (maxBytes: number) =>
      Markdownify["withStagingDir"]((dir: string) =>
        withHandle((h) => Markdownify["stageOpenedFile"](h, file, dir, maxBytes)),
      );
    const read = (maxBytes: number) =>
      withHandle((h) => Markdownify["readOpenedText"](h, file, maxBytes));
    // The file is larger than the limit when read (e.g. it grew after fstat).
    await expect(stage(4)).rejects.toThrow("exceeds the 4-byte limit");
    await expect(read(4)).rejects.toThrow("exceeds the 4-byte limit");
    // Exactly at the limit is accepted.
    expect(await read(10)).toBe("0123456789");
    expect(listStaged()).toEqual([]);
  });

  describe("Markdownify.get", () => {
    test("reads an allowed Markdown file", async () => {
      const md = path.join(allowedDir, "notes.md");
      fs.writeFileSync(md, "# Allowed notes");
      const result = await Markdownify.get({ filePath: md });
      expect(result.text).toBe("# Allowed notes");
    });

    posixOnly("refuses an ancestor swapped for a symlink after validation", async () => {
      fs.writeFileSync(path.join(allowedDir, "sub", "notes.md"), "# Allowed");
      fs.writeFileSync(path.join(outsideDir, "sub", "notes.md"), SECRET);
      _fileAccessTestHooks.afterValidate = () => {
        fs.renameSync(path.join(allowedDir, "sub"), path.join(root, "parked"));
        fs.symlinkSync(path.join(outsideDir, "sub"), path.join(allowedDir, "sub"));
      };
      await expect(
        Markdownify.get({ filePath: path.join(allowedDir, "sub", "notes.md") }),
      ).rejects.toThrow("outside the allowed directories");
    });

    posixOnly("refuses a final component swapped for a symlink after validation", async () => {
      const md = path.join(allowedDir, "notes.md");
      fs.writeFileSync(md, "# Allowed");
      fs.writeFileSync(path.join(outsideDir, "secret.md"), SECRET);
      _fileAccessTestHooks.afterValidate = () => {
        fs.rmSync(md);
        fs.symlinkSync(path.join(outsideDir, "secret.md"), md);
      };
      await expect(Markdownify.get({ filePath: md })).rejects.toThrow(
        "changed while it was being opened",
      );
    });

    test("reports outside paths and missing files distinctly", async () => {
      await expect(
        Markdownify.get({ filePath: path.join(outsideDir, "missing.md") }),
      ).rejects.toThrow("outside the allowed directories");
      await expect(
        Markdownify.get({ filePath: path.join(allowedDir, "missing.md") }),
      ).rejects.toThrow("File does not exist");
    });

    test("refuses a directory named like a Markdown file", async () => {
      fs.mkdirSync(path.join(allowedDir, "dir.md"));
      await expect(
        Markdownify.get({ filePath: path.join(allowedDir, "dir.md") }),
      ).rejects.toThrow("is not a regular file");
    });
  });
});
