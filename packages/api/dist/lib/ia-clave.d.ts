export type ProveedorIa = 'openai' | 'anthropic';
export interface CredencialIa {
    proveedor: ProveedorIa;
    /** null = la del servidor (de Lucuma). */
    clave: string | null;
    propia: boolean;
}
/** Con qué y con qué clave contesta el asistente de esta empresa. null = no hay ninguna. */
export declare function credencialIa(organizationId: string): Promise<CredencialIa | null>;
/** Lo que se muestra en Ajustes. */
export declare function estadoClaveIa(organizationId: string): Promise<{
    propia: {
        proveedor: string;
        ultimos4: string;
    } | null;
    servidor: "openai" | "anthropic" | null;
}>;
/**
 * Prueba la clave con una llamada que no cuesta (listar modelos). Devuelve el error para
 * mostrarlo, o null si sirve. Sin saldo la lista de modelos igual responde: eso se ve al
 * primer mensaje (queda en la nota del lead).
 */
export declare function probarClaveIa(proveedor: ProveedorIa, clave: string): Promise<string | null>;
export declare function guardarClaveIa(organizationId: string, proveedor: ProveedorIa | null, clave: string | null): Promise<void>;
