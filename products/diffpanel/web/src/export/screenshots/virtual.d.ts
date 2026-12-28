declare module "virtual:screenshot-viewer" {
  /** The script an exported page runs its screenshot viewer with. */
  const script: string;
  export default script;
}

declare module "virtual:encode-worker" {
  /** The script of the thread that encodes an export's images. */
  const script: string;
  export default script;
}
