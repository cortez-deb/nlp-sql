declare module "stopword" {
  export function removeStopwords(text: string[], stopwords?: string[]): string[];
}
