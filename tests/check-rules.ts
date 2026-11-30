import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const directory = await mkdtemp(join(tmpdir(), "libredirect-re2-"))
try {
  const checker = join(directory, "re2")
  const build = Bun.spawn(
    [process.env.CXX ?? "c++", "-std=c++17", join(import.meta.dir, "re2.cc"), "-o", checker, "-lre2"],
    { stderr: "inherit" }
  )
  if ((await build.exited) !== 0)
    throw new Error("Rule coverage requires a C++ compiler and the RE2 headers and library.")
  const test = Bun.spawn(["bun", "test", "tests/mv3.test.ts", "--test-name-pattern", "built-in rules"], {
    env: { ...process.env, LIBREDIRECT_TEST_RE2: checker },
    stdout: "inherit",
    stderr: "inherit",
  })
  process.exitCode = await test.exited
} finally {
  await rm(directory, { recursive: true, force: true })
}
