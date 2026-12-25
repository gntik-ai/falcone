export interface FunctionLanguage {
  componentPolicy: { checkVariant: string; componentLimit: number; wasmToolsVersion?: string };
  runtimeIds: string[];
  builderLanguage: string;
  sourceFile: string;
  entryPoint: string;
  matrixProfile: string;
  plainSettings: boolean;
  starterExample: string;
}
export const FUNCTION_LANGUAGES: readonly FunctionLanguage[];
