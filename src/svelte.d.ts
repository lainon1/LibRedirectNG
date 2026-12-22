// svelte-check resolves component types from their source files.
declare module "*.svelte" {
  const component: import("svelte").Component
  export default component
}
