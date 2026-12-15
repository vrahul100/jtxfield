import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { MapPin, CheckCircle2, AlertCircle, ShieldCheck, Loader2 } from 'lucide-react';

interface ProjectOption {
    id: number;
    name: string;
    distanceMeters?: number;
}

interface TokenInfoResponse {
    ok: boolean;
    error?: string;
    reason?: string;
    mode?: 'picker' | 'confirm';
    companyName?: string;
    workerName?: string;
    language?: 'en' | 'es';
    ticketId?: number;
    ticketSummary?: string | null;
    ticketHours?: number | null;
    projectName?: string | null;
    alreadyResolved?: boolean;
    needsConsent?: boolean;
    projects?: ProjectOption[];
}

interface SubmitResult {
    ok: boolean;
    status?: string;
    error?: string;
    reason?: string;
    ticketId?: number;
    projectName?: string | null;
    distanceMeters?: number | null;
    accuracyMeters?: number | null;
    matchingProjects?: ProjectOption[];
    projects?: ProjectOption[];
    nearestProjectName?: string | null;
    nearestDistanceMeters?: number | null;
}

function formatDistance(meters?: number | null): string {
    if (meters === null || meters === undefined || !Number.isFinite(meters)) return '';
    if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
    return `${Math.round(meters)} m`;
}

export function LocationCheck() {
    const { token } = useParams<{ token: string }>();
    const [loading, setLoading] = useState(true);
    const [info, setInfo] = useState<TokenInfoResponse | null>(null);
    const [submitting, setSubmitting] = useState(false);
    const [gpsError, setGpsError] = useState<string | null>(null);
    const [lastCoords, setLastCoords] = useState<{ latitude: number; longitude: number; accuracyMeters: number | null } | null>(null);
    const [result, setResult] = useState<SubmitResult | null>(null);
    const [showManualPicker, setShowManualPicker] = useState(false);

    useEffect(() => {
        if (!token) {
            setInfo({ ok: false, error: 'Missing link token', reason: 'not_found' });
            setLoading(false);
            return;
        }
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch(`/api/loc/${encodeURIComponent(token)}`);
                const data = (await res.json()) as TokenInfoResponse;
                if (!cancelled) {
                    setInfo(data);
                }
            } catch {
                if (!cancelled) {
                    setInfo({ ok: false, error: 'Could not connect to server', reason: 'network' });
                }
            } finally {
                if (!cancelled) setLoading(false);
            }
        })();
        return () => { cancelled = true; };
    }, [token]);

    const isEs = info?.language === 'es';

    const submitPayload = async (body: {
        latitude?: number;
        longitude?: number;
        accuracyMeters?: number | null;
        selectedProjectId?: number;
        acceptConsent?: boolean;
    }) => {
        if (!token) return;
        setSubmitting(true);
        setGpsError(null);
        try {
            const res = await fetch(`/api/loc/${encodeURIComponent(token)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ...body,
                    ...(info?.needsConsent ? { acceptConsent: true } : {}),
                }),
            });
            const data = (await res.json()) as SubmitResult;
            setResult(data);
        } catch {
            setGpsError(
                isEs
                    ? 'Error de conexión. Inténtalo de nuevo o cierra esta página — tus horas siguen guardadas.'
                    : 'Connection error. Try again or close this page — your hours are still saved.'
            );
        } finally {
            setSubmitting(false);
        }
    };

    const handleShareLocation = () => {
        setGpsError(null);
        if (!('geolocation' in navigator)) {
            setGpsError(
                isEs
                    ? 'Tu navegador no soporta ubicación. Tus horas siguen guardadas.'
                    : 'Your browser does not support location. Your hours are still saved.'
            );
            if (info?.mode === 'picker') setShowManualPicker(true);
            return;
        }

        setSubmitting(true);
        const onSuccess = (pos: GeolocationPosition) => {
            const coords = {
                latitude: pos.coords.latitude,
                longitude: pos.coords.longitude,
                accuracyMeters: Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : null,
            };
            setLastCoords(coords);
            void submitPayload(coords);
        };
        const onFinalError = (err: GeolocationPositionError) => {
            setSubmitting(false);
            if (err.code === err.PERMISSION_DENIED) {
                setGpsError(
                    isEs
                        ? 'Permiso de ubicación denegado. No pasa nada — tus horas se guardan igual.'
                        : 'Location permission denied. No problem — your hours still save normally.'
                );
            } else {
                setGpsError(
                    isEs
                        ? 'No se pudo obtener una señal GPS clara. Inténtalo de nuevo o elige tu obra abajo.'
                        : 'Could not get a clear GPS reading. Try again or pick your site below.'
                );
            }
            if (info?.mode === 'picker') setShowManualPicker(true);
        };

        // Try high-accuracy GPS first; on CoreLocation kCLErrorLocationUnknown (POSITION_UNAVAILABLE)
        // or timeout, automatically fall back to network/Wi-Fi location before surfacing an error.
        navigator.geolocation.getCurrentPosition(
            onSuccess,
            (err) => {
                if (err.code === err.PERMISSION_DENIED) {
                    onFinalError(err);
                    return;
                }
                navigator.geolocation.getCurrentPosition(
                    onSuccess,
                    onFinalError,
                    { enableHighAccuracy: false, timeout: 12000, maximumAge: 180000 }
                );
            },
            {
                enableHighAccuracy: true,
                timeout: 8000,
                maximumAge: 60000,
            }
        );
    };

    const handleSelectProject = (projectId: number) => {
        void submitPayload({
            ...(lastCoords ?? {}),
            selectedProjectId: projectId,
        });
    };

    const renderBody = () => {
        if (loading) {
            return (
                <div className="flex flex-col items-center justify-center py-12 text-slate-500 gap-3">
                    <Loader2 className="w-7 h-7 animate-spin text-primary-600" />
                    <p className="text-sm font-medium">Loading site check...</p>
                </div>
            );
        }

        if (!info || !info.ok) {
            const reason = info?.reason;
            const title = reason === 'expired'
                ? (isEs ? 'Enlace vencido' : 'Link expired')
                : reason === 'already_used'
                    ? (isEs ? 'Ya completado' : 'Already completed')
                    : reason === 'consent_revoked'
                        ? (isEs ? 'Verificación desactivada' : 'Location check turned off')
                        : (isEs ? 'Enlace no disponible' : 'Link unavailable');
            const detail = reason === 'expired'
                ? (isEs
                    ? 'Este enlace de 15 minutos venció. Tus horas siguen guardadas en Jentyx.'
                    : 'This 15-minute check link expired. Your logged hours are still saved in Jentyx.')
                : reason === 'already_used'
                    ? (isEs
                        ? 'Esta verificación de obra ya fue registrada. Puedes cerrar esta pestaña y volver a WhatsApp.'
                        : 'This site check was already recorded. You can close this tab and return to WhatsApp.')
                    : reason === 'consent_revoked'
                        ? (isEs
                            ? 'Desactivaste las verificaciones de ubicación. Responde UBICACION ON en WhatsApp si quieres activarlas.'
                            : 'Location checks are turned off for your account. Reply LOCATION ON in WhatsApp to re-enable.')
                        : (info?.error || 'You can close this tab and return to WhatsApp.');

            return (
                <div className="text-center space-y-3 py-4">
                    <div className="mx-auto w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center">
                        <AlertCircle className="w-6 h-6 text-slate-600" />
                    </div>
                    <h2 className="text-lg font-bold text-slate-900">{title}</h2>
                    <p className="text-sm text-slate-600 leading-relaxed">{detail}</p>
                </div>
            );
        }

        // Terminal or interactive results after POST
        if (result) {
            if (result.status === 'confirmed') {
                const dist = formatDistance(result.distanceMeters);
                return (
                    <div className="text-center space-y-3 py-4">
                        <div className="mx-auto w-14 h-14 rounded-full bg-emerald-100 flex items-center justify-center">
                            <CheckCircle2 className="w-8 h-8 text-emerald-600" />
                        </div>
                        <h2 className="text-xl font-bold text-emerald-950">
                            {isEs ? 'Ubicación confirmada' : 'Site confirmed'}
                        </h2>
                        <p className="text-sm font-semibold text-slate-800">
                            {result.projectName || info.projectName}
                            {dist ? ` · ${dist}` : ''}
                        </p>
                        <p className="text-xs text-slate-600 leading-relaxed">
                            {isEs
                                ? `Ticket #${result.ticketId ?? info.ticketId} actualizado. Puedes cerrar esta pestaña y volver a WhatsApp.`
                                : `Ticket #${result.ticketId ?? info.ticketId} updated. You can close this tab and return to WhatsApp.`}
                        </p>
                    </div>
                );
            }

            if (result.status === 'already_resolved') {
                return (
                    <div className="text-center space-y-3 py-4">
                        <div className="mx-auto w-12 h-12 rounded-full bg-primary-100 flex items-center justify-center">
                            <CheckCircle2 className="w-6 h-6 text-primary-600" />
                        </div>
                        <h2 className="text-lg font-bold text-slate-900">
                            {isEs ? 'Proyecto ya seleccionado' : 'Job already selected'}
                        </h2>
                        <p className="text-sm text-slate-600">
                            {isEs
                                ? `El ticket #${result.ticketId ?? info.ticketId} ya está asignado${result.projectName ? ` a ${result.projectName}` : ''}. Puedes volver a WhatsApp.`
                                : `Ticket #${result.ticketId ?? info.ticketId} is already saved${result.projectName ? ` on ${result.projectName}` : ''}. You can return to WhatsApp.`}
                        </p>
                    </div>
                );
            }

            if (result.status === 'off_site') {
                const dist = formatDistance(result.distanceMeters);
                return (
                    <div className="text-center space-y-3 py-4">
                        <div className="mx-auto w-12 h-12 rounded-full bg-amber-100 flex items-center justify-center">
                            <MapPin className="w-6 h-6 text-amber-700" />
                        </div>
                        <h2 className="text-lg font-bold text-slate-900">
                            {isEs ? 'Horas guardadas (fuera de obra)' : 'Hours saved (marked off-site)'}
                        </h2>
                        <p className="text-sm text-slate-600 leading-relaxed">
                            {isEs
                                ? `Tu dispositivo reportó una ubicación fuera del perímetro de ${result.projectName || info.projectName || 'la obra'}${dist ? ` (${dist})` : ''}. Tus horas siguen guardadas.`
                                : `Your device reported a location outside ${result.projectName || info.projectName || 'the site'}'s geofence${dist ? ` (${dist} away)` : ''}. Your hours are still saved.`}
                        </p>
                    </div>
                );
            }

            if (result.status === 'not_confirmed') {
                return (
                    <div className="text-center space-y-3 py-4">
                        <div className="mx-auto w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center">
                            <MapPin className="w-6 h-6 text-slate-600" />
                        </div>
                        <h2 className="text-lg font-bold text-slate-900">
                            {isEs ? 'Horas guardadas' : 'Hours saved'}
                        </h2>
                        <p className="text-sm text-slate-600 leading-relaxed">
                            {result.reason === 'low_gps_accuracy'
                                ? (isEs
                                    ? `La señal GPS fue débil (±${result.accuracyMeters ?? '?'}m), por lo que el sitio quedó sin confirmar. Tus horas se guardaron normalmente.`
                                    : `GPS signal was weak (±${result.accuracyMeters ?? '?'}m), so site location wasn't confirmed. Your hours are saved normally.`)
                                : (isEs
                                    ? 'Ticket actualizado. Puedes cerrar esta pestaña y volver a WhatsApp.'
                                    : 'Ticket updated. You can close this tab and return to WhatsApp.')}
                        </p>
                    </div>
                );
            }

            if (result.status === 'ambiguous' && result.matchingProjects && result.matchingProjects.length > 0) {
                return (
                    <div className="space-y-4">
                        <div className="text-center space-y-1">
                            <h2 className="text-lg font-bold text-slate-900">
                                {isEs ? 'Hay más de una obra cerca' : 'Multiple nearby job sites'}
                            </h2>
                            <p className="text-sm text-slate-600">
                                {isEs
                                    ? 'Toca la obra correcta para registrar este ticket:'
                                    : 'Tap the exact job site for this log:'}
                            </p>
                        </div>
                        <div className="space-y-2">
                            {result.matchingProjects.map((p) => (
                                <button
                                    key={p.id}
                                    type="button"
                                    disabled={submitting}
                                    onClick={() => handleSelectProject(p.id)}
                                    className="w-full flex items-center justify-between px-4 py-3.5 rounded-xl border-2 border-primary-200 bg-primary-50/70 hover:bg-primary-100 text-left font-semibold text-slate-900 transition-colors cursor-pointer disabled:opacity-50"
                                >
                                    <span>{p.name}</span>
                                    {p.distanceMeters !== undefined && (
                                        <span className="text-xs font-bold text-primary-800 bg-white px-2 py-0.5 rounded-full border border-primary-200">
                                            {formatDistance(p.distanceMeters)}
                                        </span>
                                    )}
                                </button>
                            ))}
                        </div>
                    </div>
                );
            }

            if (result.status === 'off_site_pick' || result.status === 'low_accuracy_pick') {
                const options = result.projects ?? info.projects ?? [];
                return (
                    <div className="space-y-4">
                        <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-950">
                            {result.status === 'low_accuracy_pick'
                                ? (isEs
                                    ? `Señal GPS débil (±${result.accuracyMeters ?? '?'}m). Elige tu obra abajo — tus horas se guardarán normalmente.`
                                    : `GPS signal was weak (±${result.accuracyMeters ?? '?'}m). Pick your job below — your hours still save normally.`)
                                : (isEs
                                    ? `No coincidió con una obra cercana${result.nearestProjectName ? ` (más cercana: ${result.nearestProjectName} a ${formatDistance(result.nearestDistanceMeters)})` : ''}. Elige tu obra abajo:`
                                    : `You don't appear inside a job geofence${result.nearestProjectName ? ` (nearest: ${result.nearestProjectName}, ${formatDistance(result.nearestDistanceMeters)} away)` : ''}. Pick your job below:`)}
                        </div>
                        <div className="space-y-2">
                            {options.map((p) => (
                                <button
                                    key={p.id}
                                    type="button"
                                    disabled={submitting}
                                    onClick={() => handleSelectProject(p.id)}
                                    className="w-full px-4 py-3 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-left font-semibold text-slate-900 transition-colors cursor-pointer disabled:opacity-50"
                                >
                                    {p.name}
                                </button>
                            ))}
                        </div>
                    </div>
                );
            }

            if (!result.ok) {
                return (
                    <div className="text-center space-y-3 py-4">
                        <AlertCircle className="w-10 h-10 text-amber-600 mx-auto" />
                        <p className="text-sm font-semibold text-slate-900">{result.error || 'Could not complete site check.'}</p>
                        <p className="text-xs text-slate-500">
                            {isEs ? 'Tus horas siguen guardadas en Jentyx.' : 'Your logged hours are still saved in Jentyx.'}
                        </p>
                    </div>
                );
            }
        }

        if (info.alreadyResolved && info.mode === 'picker') {
            return (
                <div className="text-center space-y-3 py-4">
                    <div className="mx-auto w-12 h-12 rounded-full bg-emerald-100 flex items-center justify-center">
                        <CheckCircle2 className="w-6 h-6 text-emerald-600" />
                    </div>
                    <h2 className="text-lg font-bold text-slate-900">
                        {isEs ? 'Ticket ya resuelto' : 'Ticket already resolved'}
                    </h2>
                    <p className="text-sm text-slate-600">
                        {isEs
                            ? `El ticket #${info.ticketId} ya fue asignado${info.projectName ? ` a ${info.projectName}` : ''}. Puedes volver a WhatsApp.`
                            : `Ticket #${info.ticketId} is already assigned${info.projectName ? ` to ${info.projectName}` : ''}. You can return to WhatsApp.`}
                    </p>
                </div>
            );
        }

        return (
            <div className="space-y-5">
                {/* Ticket Summary Card */}
                <div className="rounded-xl bg-slate-50 border border-slate-200 p-4 space-y-1">
                    <div className="flex items-center justify-between text-xs font-bold uppercase tracking-wider text-slate-500">
                        <span>{info.companyName}</span>
                        <span>#{info.ticketId}</span>
                    </div>
                    {info.projectName && (
                        <div className="text-base font-bold text-slate-900">{info.projectName}</div>
                    )}
                    <div className="text-sm text-slate-700">
                        {info.ticketHours !== null && info.ticketHours !== undefined ? `${info.ticketHours}h · ` : ''}
                        {info.ticketSummary || (isEs ? 'Registro de trabajo' : 'Work log')}
                    </div>
                </div>

                {/* Primary One-Tap Action */}
                <div className="space-y-3">
                    <button
                        type="button"
                        disabled={submitting}
                        onClick={handleShareLocation}
                        className="w-full flex items-center justify-center gap-2 py-4 px-5 rounded-xl bg-primary-600 hover:bg-primary-700 active:bg-primary-800 text-white font-bold text-base shadow-sm transition-colors cursor-pointer disabled:opacity-60"
                    >
                        {submitting ? (
                            <Loader2 className="w-5 h-5 animate-spin" />
                        ) : (
                            <MapPin className="w-5 h-5" />
                        )}
                        <span>
                            {submitting
                                ? (isEs ? 'Verificando ubicación...' : 'Checking location...')
                                : info.needsConsent
                                    ? (info.mode === 'picker'
                                        ? (isEs ? 'Aceptar y elegir obra por ubicación' : 'Agree & pick job by location')
                                        : (isEs ? 'Aceptar y confirmar que estoy en obra' : 'Agree & confirm I’m on site'))
                                    : info.mode === 'picker'
                                        ? (isEs ? 'Compartir ubicación y elegir obra' : 'Share my location & pick job')
                                        : (isEs ? 'Confirmar que estoy en obra' : 'Confirm I’m on site')}
                        </span>
                    </button>

                    {gpsError && (
                        <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3 leading-relaxed">
                            {gpsError}
                        </p>
                    )}

                    {/* Manual fallback in picker mode */}
                    {info.mode === 'picker' && info.projects && info.projects.length > 0 && (
                        <div className="pt-1">
                            {!showManualPicker ? (
                                <button
                                    type="button"
                                    onClick={() => setShowManualPicker(true)}
                                    className="w-full text-xs font-semibold text-slate-600 hover:text-slate-900 py-2 cursor-pointer"
                                >
                                    {isEs ? 'O elegir la obra manualmente sin GPS' : 'Or pick your job manually without GPS'}
                                </button>
                            ) : (
                                <div className="space-y-2 pt-2 border-t border-slate-200">
                                    <p className="text-xs font-semibold text-slate-600">
                                        {isEs ? 'Elige tu obra:' : 'Pick your job:'}
                                    </p>
                                    {info.projects.map((p) => (
                                        <button
                                            key={p.id}
                                            type="button"
                                            disabled={submitting}
                                            onClick={() => handleSelectProject(p.id)}
                                            className="w-full px-4 py-3 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-left text-sm font-semibold text-slate-900 transition-colors cursor-pointer disabled:opacity-50"
                                        >
                                            {p.name}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}
                </div>

                {/* Privacy Trust Statement */}
                <div className="flex items-start gap-2.5 p-3 rounded-xl bg-emerald-50/70 border border-emerald-200 text-xs text-emerald-950 leading-relaxed">
                    <ShieldCheck className="w-4 h-4 text-emerald-700 flex-shrink-0 mt-0.5" />
                    <div>
                        {isEs
                            ? 'Verificación única de ubicación para proteger tus horas registradas. Jentyx nunca te rastrea en segundo plano. Responde UBICACION OFF en WhatsApp para desactivarla.'
                            : 'One-time device location check to protect your logged hours. Jentyx never tracks you in the background. Reply LOCATION OFF in WhatsApp anytime to opt out.'}
                    </div>
                </div>
            </div>
        );
    };

    return (
        <div className="h-screen overflow-y-auto bg-slate-100">
            <div className="min-h-full flex flex-col items-center justify-center p-4 gap-4">
                <div className="w-full max-w-md bg-white rounded-2xl shadow-md border border-slate-200 overflow-hidden">
                    <div className="bg-slate-900 px-5 py-4 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                            <span className="px-2 py-0.5 rounded bg-accent-500 text-white font-black text-xs tracking-wider">
                                JENTYX
                            </span>
                            <span className="text-white font-semibold text-sm">
                                {isEs ? 'Verificación de Obra' : 'Site Check'}
                            </span>
                        </div>
                        <MapPin className="w-4 h-4 text-accent-400" />
                    </div>
                    <div className="p-5">{renderBody()}</div>
                </div>
                <footer className="text-center text-xs text-slate-500">
                    <div className="flex items-center justify-center gap-2 flex-wrap">
                        <Link to="/legal/terms" className="hover:text-primary-700 hover:underline">
                            {isEs ? 'Términos' : 'Terms'}
                        </Link>
                        <span aria-hidden="true">&middot;</span>
                        <Link to="/legal/privacy" className="hover:text-primary-700 hover:underline">
                            {isEs ? 'Privacidad' : 'Privacy'}
                        </Link>
                        <span aria-hidden="true">&middot;</span>
                        <Link to="/legal/license" className="hover:text-primary-700 hover:underline">
                            {isEs ? 'Licencia' : 'License'}
                        </Link>
                    </div>
                </footer>
            </div>
        </div>
    );
}
