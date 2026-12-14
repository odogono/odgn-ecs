// The baseline's inputs, imported as text (`with { type: 'text' }`)
declare module '*.edl' {
  const text: string;
  export default text;
}
declare module '*.talk' {
  const text: string;
  export default text;
}
