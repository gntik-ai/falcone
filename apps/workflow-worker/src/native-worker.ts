// Keep the native command independent of the Temporal entry point and SDK.
const loadNativeWorker = new Function('return import("./native-worker-runtime.mjs")');
if (require.main === module) {
  loadNativeWorker().then((runtime: { main(): Promise<void> }) => runtime.main()).then(() => process.exit(0)).catch(() => {
    console.error('NATIVE_WORKER_FAILED');
    process.exitCode = 1;
  });
}
export {};
