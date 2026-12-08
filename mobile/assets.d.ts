// Metro resolves bundled assets to a numeric module id.
declare module '*.png' {
  const asset: number;
  export default asset;
}

declare module '*.ttf' {
  const asset: number;
  export default asset;
}
