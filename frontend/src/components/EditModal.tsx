import React from 'react';
import { X } from 'lucide-react';
import { useToast } from '../lib/toast';

export interface EditField {
    name: string;
    label: string;
    type: 'text' | 'textarea' | 'select' | 'number';
    value: string | number | null;
    options?: { value: string | number; label: string }[]; // For select fields
    required?: boolean;
    rows?: number; // For textarea
}

interface EditModalProps {
    isOpen: boolean;
    title: string;
    fields: EditField[];
    onSave: (values: Record<string, any>) => Promise<void>;
    onClose: () => void;
    loading?: boolean;
}

export function EditModal({ isOpen, title, fields, onSave, onClose, loading }: EditModalProps) {
    const { toast } = useToast();
    const [values, setValues] = React.useState<Record<string, any>>({});
    const [saving, setSaving] = React.useState(false);

    // Initialize values when modal opens
    React.useEffect(() => {
        if (isOpen) {
            const initialValues: Record<string, any> = {};
            fields.forEach(field => {
                initialValues[field.name] = field.value ?? '';
            });
            setValues(initialValues);
        }
    }, [isOpen, fields]);

    React.useEffect(() => {
        if (!isOpen) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !saving) onClose();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [isOpen, saving, onClose]);

    if (!isOpen) return null;

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setSaving(true);
        try {
            await onSave(values);
            onClose();
        } catch (error) {
            console.error('Failed to save:', error);
            toast.error(error instanceof Error ? error.message : 'Failed to save changes');
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="fixed inset-0 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true" aria-labelledby="edit-modal-title">
            <div className="bg-white rounded-xl border border-slate-200 shadow-xl max-w-2xl w-full max-h-[90vh] overflow-y-auto">
                {/* Header */}
                <div className="flex items-center justify-between p-6 border-b border-slate-200">
                    <h2 id="edit-modal-title" className="text-lg font-semibold text-primary-950">{title}</h2>
                    <button
                        type="button"
                        onClick={onClose}
                        className="p-1 rounded-md text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer"
                        disabled={saving}
                        aria-label="Close"
                    >
                        <X className="w-5 h-5" />
                    </button>
                </div>

                {/* Form */}
                <form onSubmit={handleSubmit}>
                    <div className="p-6 space-y-4">
                        {fields.map((field) => (
                            <div key={field.name}>
                                <label className="block text-sm font-medium text-slate-700 mb-1">
                                    {field.label}
                                    {field.required && <span className="text-rose-500 ml-1">*</span>}
                                </label>

                                {field.type === 'textarea' ? (
                                    <textarea
                                        value={values[field.name] ?? ''}
                                        onChange={(e) => setValues({ ...values, [field.name]: e.target.value })}
                                        className="input-field w-full"
                                        rows={field.rows || 4}
                                        required={field.required}
                                    />
                                ) : field.type === 'select' ? (
                                    <select
                                        value={values[field.name] ?? ''}
                                        onChange={(e) => setValues({ ...values, [field.name]: e.target.value })}
                                        className="input-field w-full"
                                        required={field.required}
                                    >
                                        <option value="">Select...</option>
                                        {field.options?.map((opt) => (
                                            <option key={opt.value} value={opt.value}>
                                                {opt.label}
                                            </option>
                                        ))}
                                    </select>
                                ) : field.type === 'number' ? (
                                    <input
                                        type="number"
                                        step="0.01"
                                        value={values[field.name] ?? ''}
                                        onChange={(e) => setValues({ ...values, [field.name]: e.target.value })}
                                        className="input-field w-full"
                                        required={field.required}
                                    />
                                ) : (
                                    <input
                                        type="text"
                                        value={values[field.name] ?? ''}
                                        onChange={(e) => setValues({ ...values, [field.name]: e.target.value })}
                                        className="input-field w-full"
                                        required={field.required}
                                    />
                                )}
                            </div>
                        ))}
                    </div>

                    {/* Footer */}
                    <div className="flex items-center justify-end gap-3 p-6 border-t border-slate-200 bg-slate-50 rounded-b-xl">
                        <button
                            type="button"
                            onClick={onClose}
                            className="btn-secondary btn-sm"
                            disabled={saving}
                        >
                            Cancel
                        </button>
                        <button
                            type="submit"
                            className="btn-primary btn-sm"
                            disabled={saving || loading}
                        >
                            {saving ? 'Saving...' : 'Save Changes'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}
