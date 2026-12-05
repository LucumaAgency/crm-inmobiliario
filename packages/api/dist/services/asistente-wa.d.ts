/**
 * Lo dispara la cola (`wa.bot.responder`) por cada mensaje entrante, como tarea
 * desprendida. Sale sin hacer nada si el asistente no corresponde.
 */
export declare function responderConAsistente(conversationId: string, messageId: string): Promise<void>;
