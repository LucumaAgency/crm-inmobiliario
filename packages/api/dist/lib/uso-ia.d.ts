export type FuncionIa = 'asistente_wa' | 'nota_voz';
interface Uso {
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
}
export declare function costoUsd(modelo: string, u: Uso): number;
/** Nunca lanza: medir no puede romper la respuesta al cliente. */
export declare function registrarUsoIa(organizationId: string, funcion: FuncionIa, res: {
    model?: string;
    usage?: Uso | null;
}, clavePropia?: boolean): Promise<void>;
export {};
