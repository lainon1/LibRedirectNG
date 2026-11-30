import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto"
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const build = Bun.spawn(["bun", "run", "build"], { stdout: "inherit", stderr: "inherit" })
if (await build.exited) process.exit(1)

const output = resolve("dist/libredirect-mv3")
const keyPath = resolve(process.env.LIBREDIRECT_PACK_KEY ?? ".libredirect-mv3.pem")

async function signingKey() {
  const key = Bun.file(keyPath)
  if (await key.exists()) return createPrivateKey(await key.text())

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  await mkdir(dirname(keyPath), { recursive: true })
  try {
    await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" })
    return privateKey
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
    return createPrivateKey(await key.text())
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

const key = await signingKey()
if (key.asymmetricKeyType !== "rsa") throw new Error("The CRX signing key must be RSA")
const publicKey = createPublicKey(key).export({ format: "der", type: "spki" })
const id = createHash("sha256").update(publicKey).digest().subarray(0, 16)
const extensionId = [...id.toString("hex")].map(digit => String.fromCharCode(97 + parseInt(digit, 16))).join("")

const directory = await mkdtemp(join(tmpdir(), "libredirect-pack-"))
try {
  const zipPath = join(directory, "extension.zip")
  const zip = Bun.spawn(["zip", "-q", "-X", "-r", zipPath, "."], { cwd: output, stderr: "inherit" })
  if (await zip.exited) throw new Error("Could not create the extension ZIP")
  const archive = Buffer.from(await Bun.file(zipPath).arrayBuffer())

  // https://chromium.googlesource.com/chromium/src/+/main/components/crx_file/crx3.proto
  const signedData = bytesField(1, id)
  const payload = Buffer.concat([Buffer.from("CRX3 SignedData\0"), uint32(signedData.length), signedData, archive])
  const signature = sign("RSA-SHA256", payload, key)
  const proof = Buffer.concat([bytesField(1, publicKey), bytesField(2, signature)])
  const header = Buffer.concat([bytesField(2, proof), bytesField(10000, signedData)])
  const file = Buffer.concat([Buffer.from("Cr24"), uint32(3), uint32(header.length), header, archive])

  const temporaryCrx = `${output}.crx.${process.pid}.tmp`
  try {
    await Bun.write(temporaryCrx, file)
    await rename(temporaryCrx, `${output}.crx`)
  } finally {
    await rm(temporaryCrx, { force: true })
  }
} finally {
  await rm(directory, { recursive: true, force: true })
}
console.log(`Packed ${output}.crx (${extensionId})`)
