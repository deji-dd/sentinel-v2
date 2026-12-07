// The Logger implementation lives in the leaf `@sentinel/logger` package
// (declared in this package's dependencies): `@sentinel/database`
// imports Logger from that leaf, while this package's oil-rig modules
// dynamically import `@sentinel/database`.
// Keeping the implementation here made database → utils → database a
// load-order cycle through the utils barrel. Re-exported so existing
// `@sentinel/utils` Logger imports are unchanged; new cross-package
// imports should use `@sentinel/logger` directly so the single ALS
// instance comes from the leaf, not this barrel.
export * from "@sentinel/logger";
