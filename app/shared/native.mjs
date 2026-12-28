// Private, versioned wire format for the fixed in-VM Rust runner. Only
// integers and a bounded sequence of arithmetic operations cross this tunnel.
export const RUST_ABI = 1;
export const kernels = [
  "integer",
  "sum",
  "squares",
  "len",
  "min",
  "max",
  "range_sum",
  "range_squares",
  "checkout",
  "price_sweep",
];

export function encodeNative({ abi, kernel, program, inputs, timeout }) {
  if (
    abi !== RUST_ABI ||
    !kernels.includes(kernel) ||
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > 10 ||
    !Array.isArray(program) ||
    program.length > 64 ||
    !!program.length !== (kernel === "integer") ||
    !program.every(
      (op) =>
        typeof op === "string" &&
        /^(?:v\d{1,2}|c\d{1,16}|add|sub|mul|div|mod|sq|neg|abs|max|min)$/.test(
          op,
        ),
    ) ||
    !Array.isArray(inputs) ||
    inputs.length < 1 ||
    inputs.length > 16 ||
    !inputs.every(
      (row) =>
        Array.isArray(row) &&
        row.length <= 4096 &&
        row.every(Number.isSafeInteger),
    )
  ) {
    throw Error("invalid_native_request");
  }
  return (
    ["AW" + RUST_ABI, timeout, inputs.length, kernel, ...program].join(" ") +
    "\n" +
    inputs.map((row) => row.join(",") + "\n").join("")
  );
}
