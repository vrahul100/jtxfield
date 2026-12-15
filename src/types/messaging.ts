export type MessageSource = 'sms' | 'whatsapp';

export interface MessageLocationPin {
    latitude: number;
    longitude: number;
    address?: string;
    label?: string;
}

export interface NormalizedMessage {
    messageId: string;    // Twilio's MessageSid
    sender: string;       // The raw phone number (no "whatsapp:" prefix)
    source: MessageSource;
    text: string;         // The message body
    media: Array<{
        url: string;
        contentType: string;
    }>;
    location?: MessageLocationPin;
    timestamp: string;
}

export interface ValidationResult {
    valid: boolean;
    error?: string;
    sanitizedData?: {
        fromPhone: string;
        textBody: string;
        imageUrl: string | null;
    };
}
