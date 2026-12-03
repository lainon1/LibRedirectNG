import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto"
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { archiveExtension } from "./build.ts"

const dist = resolve("dist")
const output = join(dist, "libredirect-mv3.crx")
const requestedKey = resolve(process.env.LIBREDIRECT_PACK_KEY ?? ".libredirect-mv3.pem")

async function physicalPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
    const parent = dirname(path)
    if (parent === path) throw error
    return join(await physicalPath(parent), basename(path))
  }
}

function containsPath(directory: string, path: string) {
  const entry = relative(directory, path)
  return !isAbsolute(entry) && entry !== ".." && !entry.startsWith(`..${sep}`)
}

const source = resolve("src")
const [keyPath, realSource, realDist] = await Promise.all([requestedKey, source, dist].map(physicalPath))
if (
  [source, realSource, dist, realDist].some(directory =>
    [requestedKey, keyPath].some(path => containsPath(directory, path))
  )
) {
  throw new Error("Keep the CRX signing key outside the src and dist directories")
}

async function signingKey() {
  try {
    return createPrivateKey(await readFile(keyPath))
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
  }
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const parent = dirname(keyPath)
  await mkdir(parent, { recursive: true })
  const directory = await mkdtemp(join(parent, ".libredirect-key-"))
  try {
    const temporary = join(directory, "key")
    await writeFile(temporary, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 })
    try {
      // Publish a complete key without replacing a key created by another pack job.
      await link(temporary, keyPath)
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
      return createPrivateKey(await readFile(keyPath))
    }
    return privateKey
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function varint(value: number) {
  const bytes = []
  while (value >= 128) {
    bytes.push((value & 127) | 128)
    value >>>= 7
  }
  bytes.push(value)
  return Buffer.from(bytes)
}

function bytesField(number: number, value: Uint8Array) {
  return Buffer.concat([varint((number << 3) | 2), varint(value.length), value])
}

function uint32(value: number) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value)
  return buffer
}

await mkdir(dist, { recursive: true })
const directory = await mkdtemp(join(dist, ".libredirect-pack-"))
try {
  const zipPath = await archiveExtension(directory, false)
  const archive = Buffer.from(await Bun.file(zipPath).arrayBuffer())
  const key = await signingKey()
  if (key.asymmetricKeyType !== "rsa") throw new Error("The CRX signing key must be RSA")
  const publicKey = createPublicKey(key).export({ format: "der", type: "spki" })
  const id = createHash("sha256").update(publicKey).digest().subarray(0, 16)
  const extensionId = [...id.toString("hex")].map(digit => String.fromCharCode(97 + parseInt(digit, 16))).join("")

  // https://chromium.googlesource.com/chromium/src/+/main/components/crx_file/crx3.proto
  const signedData = bytesField(1, id)
  const payload = Buffer.concat([Buffer.from("CRX3 SignedData\0"), uint32(signedData.length), signedData, archive])
  const signature = sign("RSA-SHA256", payload, key)
  const proof = Buffer.concat([bytesField(1, publicKey), bytesField(2, signature)])
  const header = Buffer.concat([bytesField(2, proof), bytesField(10000, signedData)])
  const file = Buffer.concat([Buffer.from("Cr24"), uint32(3), uint32(header.length), header, archive])

  const temporaryCrx = join(directory, "extension.crx")
  await Bun.write(temporaryCrx, file)
  await rename(temporaryCrx, output)
  console.log(`Packed ${output} (${extensionId})`)
} finally {
  await rm(directory, { recursive: true, force: true })
}
