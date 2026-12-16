import type { Library } from "bun:ffi"

// The Node CLI enables the built-in FFI module. Only use the primitive
// argument types shared by the two runtimes, including NUL-terminated buffers.
type Signature = {
  args: readonly ("ptr" | "i32" | "i64" | "u16" | "u32")[]
  returns: "i32" | "i64" | "ptr"
}

export function dlopen<const Symbols extends Record<string, Signature>>(
  path: string,
  symbols: Symbols,
): Library<Symbols> {
  const ffi = process.getBuiltinModule("node:ffi")
  if (!ffi || !("dlopen" in ffi) || typeof ffi.dlopen !== "function")
    throw new Error("Secure file operations require Node with --experimental-ffi")
  const definitions = Object.fromEntries(
    Object.entries(symbols).map(([name, signature]) => [
      name,
      { arguments: signature.args, return: signature.returns },
    ]),
  )
  const { lib, functions } = ffi.dlopen(path, definitions)
  return { symbols: functions, close: () => lib.close() }
}
