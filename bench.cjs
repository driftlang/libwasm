const fs = require("node:fs");
const { performance } = require("node:perf_hooks");

const SAMPLE_WAT = `(module
  (memory (export "mem") 1)
  (func (export "add") (param i32 i32) (result i32)
    local.get 0
    local.get 1
    i32.add)
  (func (export "sum_to_n") (param $n i32) (result i32)
    (local $acc i32)
    (local $i i32)
    block $done
      loop $again
        local.get $i
        local.get $n
        i32.ge_s
        br_if $done
        local.get $acc
        local.get $i
        i32.add
        local.set $acc
        local.get $i
        i32.const 1
        i32.add
        local.set $i
        br $again
      end
    end
    local.get $acc)
  (func (export "simd_vec_add") (param $a i32) (param $b i32) (param $dst i32)
    local.get $dst
    local.get $a
    v128.load
    local.get $b
    v128.load
    i32x4.add
    v128.store)
  (func (export "simd_dot_i32x4") (param $a i32) (param $b i32) (result i32)
    (local $prod v128)
    local.get $a
    v128.load
    local.get $b
    v128.load
    i32x4.mul
    local.set $prod
    local.get $prod
    i32x4.extract_lane 0
    local.get $prod
    i32x4.extract_lane 1
    i32.add
    local.get $prod
    i32x4.extract_lane 2
    i32.add
    local.get $prod
    i32x4.extract_lane 3
    i32.add))`;

const BENCH_WAT = `(func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)`.repeat(5000);

function callVecFn(instance, fnName, inputBytes) {
  const { __alloc, __free, memory } = instance.exports;
  const fn = instance.exports[fnName];
  if (typeof fn !== "function") {
    throw new Error(`Export '${fnName}' not found on Wasm instance`);
  }

  const dataPtr = __alloc(inputBytes.length);
  const hdrPtr = __alloc(12);
  new Uint8Array(memory.buffer, dataPtr, inputBytes.length).set(inputBytes);
  const hdrView = new Uint32Array(memory.buffer, hdrPtr, 3);
  hdrView[0] = dataPtr;
  hdrView[1] = inputBytes.length;
  hdrView[2] = inputBytes.length;

  const outHdrPtr = fn(hdrPtr);
  const outHdr = new Uint32Array(memory.buffer, outHdrPtr, 3);
  const outDataPtr = outHdr[0];
  const outLen = outHdr[1];

  const outBytes = new Uint8Array(memory.buffer.slice(outDataPtr, outDataPtr + outLen));
  __free(outDataPtr);
  __free(outHdrPtr);
  return outBytes;
}

function verifySampleModule(wasmBytes) {
  const mod = new WebAssembly.Module(wasmBytes);
  const inst = new WebAssembly.Instance(mod);
  const { add, sum_to_n, simd_vec_add, simd_dot_i32x4, mem } = inst.exports;

  const sumAdd = add(20, 22);
  const sumLoop = sum_to_n(10);

  const i32View = new Int32Array(mem.buffer, 0, 12);
  i32View.set([10, 20, 30, 40, 1, 2, 3, 4, 0, 0, 0, 0]);
  simd_vec_add(0, 16, 32);
  const vecSum = Array.from(i32View.slice(8, 12));
  const dot = simd_dot_i32x4(0, 16);

  return { sumAdd, sumLoop, vecSum, dot };
}

async function runSuite(label, filePath, iters = 30) {
  if (!fs.existsSync(filePath)) {
    console.log(`[${label}] File not found: ${filePath}\n`);
    return;
  }

  const compilerBytes = fs.readFileSync(filePath);
  const { instance } = await WebAssembly.instantiate(compilerBytes);

  // 1. Compile SAMPLE_WAT (.wat -> .wasm) and execute
  const compiled = callVecFn(instance, "compile_wat_js", Buffer.from(SAMPLE_WAT, "utf8"));
  const res1 = verifySampleModule(compiled);

  // 2. Round-trip the compiled binary (.wasm -> decode_wasm -> emit_wasm_module -> .wasm)
  const roundtripped = callVecFn(instance, "roundtrip_wasm_js", compiled);
  const res2 = verifySampleModule(roundtripped);

  // 3. Self-host round-trip: decode & re-emit libwasm's own binary!
  const selfRoundtripped = callVecFn(instance, "roundtrip_wasm_js", compilerBytes);
  const selfValid = WebAssembly.validate(selfRoundtripped);

  // 4. Benchmark compile_wat (.wat -> .wasm) and roundtrip_wasm (.wasm -> .wasm)
  const benchWatBytes = Buffer.from(BENCH_WAT, "utf8");
  const benchWasmBytes = callVecFn(instance, "compile_wat_js", benchWatBytes);

  for (let i = 0; i < 3; i++) {
    callVecFn(instance, "compile_wat_js", benchWatBytes);
    callVecFn(instance, "roundtrip_wasm_js", benchWasmBytes);
  }

  const t0 = performance.now();
  for (let i = 0; i < iters; i++) {
    callVecFn(instance, "compile_wat_js", benchWatBytes);
  }
  const dtCompile = performance.now() - t0;

  const t1 = performance.now();
  for (let i = 0; i < iters; i++) {
    callVecFn(instance, "roundtrip_wasm_js", benchWasmBytes);
  }
  const dtRoundtrip = performance.now() - t1;

  const compileMBs = (benchWatBytes.length * iters) / (dtCompile * 1000);
  const roundtripMBs = (benchWasmBytes.length * iters) / (dtRoundtrip * 1000);

  console.log(`=== ${label} (${filePath}, ${compilerBytes.length} bytes) ===`);
  console.log(`  1. compile_wat    : VALID (${compiled.length} B) -> add=${res1.sumAdd}, sum=${res1.sumLoop}, simd=[${res1.vecSum}], dot=${res1.dot}`);
  console.log(`  2. roundtrip_wasm : VALID (${roundtripped.length} B) -> add=${res2.sumAdd}, sum=${res2.sumLoop}, simd=[${res2.vecSum}], dot=${res2.dot}`);
  console.log(`  3. self-roundtrip : ${selfValid ? "VALID" : "INVALID"} (${compilerBytes.length} B -> ${selfRoundtripped.length} B)`);
  console.log(`  4. compile speed  : ${(dtCompile / iters).toFixed(3)} ms / 410 KB (${compileMBs.toFixed(1)} MB/s)`);
  console.log(`  5. decode+emit    : ${(dtRoundtrip / iters).toFixed(3)} ms / ${(benchWasmBytes.length / 1000).toFixed(0)} KB (${roundtripMBs.toFixed(1)} MB/s)\n`);
}

(async () => {
  await runSuite("Raw driftc output", "./bench.wasm");
  await runSuite("wasm-opt output", "./bencho.wasm");
})();
