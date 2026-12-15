/* [Attorney Review Recommended Before Public GA] */
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, FileText, Globe, Scale, ShieldCheck } from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../hooks/useAuth';

type LegalDoc = 'terms' | 'privacy' | 'license';
type LegalLang = 'en' | 'es';

interface LegalMetadata {
    termsVersion: string;
    privacyVersion: string;
    licenseVersion: string;
    effectiveDate: string;
}

const FALLBACK_META: LegalMetadata = {
    termsVersion: '2026-12-v1',
    privacyVersion: '2026-12-v1',
    licenseVersion: '2026-12-v1',
    effectiveDate: '2026-12-15',
};

const OSS_NOTICES = [
    { name: 'React & React DOM', version: '^18.2.0', license: 'MIT', purpose: 'Web UI rendering' },
    { name: 'React Router DOM', version: '^6.20.1', license: 'MIT', purpose: 'Client-side routing' },
    { name: 'Hono', version: '^4.10.7', license: 'MIT', purpose: 'Backend HTTP API framework' },
    { name: 'Vite', version: '^5.0.8', license: 'MIT', purpose: 'Frontend build & dev server' },
    { name: 'Tailwind CSS', version: '^3.4.0', license: 'MIT', purpose: 'Design system & utility styling' },
    { name: 'Lucide React', version: '^0.562.0', license: 'ISC', purpose: 'UI iconography' },
    { name: 'postgres.js', version: '^3.4.7', license: 'Unlicense', purpose: 'PostgreSQL client driver' },
    { name: 'PDFKit', version: '^0.18.0', license: 'MIT', purpose: 'Change Order & report PDF generation' },
    { name: 'Zod', version: '^4.2.1', license: 'MIT', purpose: 'Schema validation' },
    { name: 'bcryptjs', version: '^3.0.3', license: 'MIT', purpose: 'Password hashing' },
    { name: 'Twilio Node SDK', version: '^5.11.1', license: 'MIT', purpose: 'WhatsApp & SMS messaging transport' },
    { name: 'Groq SDK', version: '^0.37.0', license: 'Apache-2.0', purpose: 'AI transcription & routing client' },
    { name: 'Vitest', version: '^4.0.15', license: 'MIT', purpose: 'Automated test runner' },
];

function normalizeDoc(doc?: string): LegalDoc {
    if (doc === 'privacy' || doc === 'license' || doc === 'terms') {
        return doc;
    }
    return 'terms';
}

export function LegalPage() {
    const { doc } = useParams<{ doc?: string }>();
    const [searchParams, setSearchParams] = useSearchParams();
    const navigate = useNavigate();
    const { user } = useAuth();

    const activeDoc = normalizeDoc(doc);
    const lang: LegalLang = searchParams.get('lang') === 'es' ? 'es' : 'en';
    const [meta, setMeta] = useState<LegalMetadata>(FALLBACK_META);

    useEffect(() => {
        let cancelled = false;
        api<LegalMetadata>('/api/legal/current')
            .then((data) => {
                if (!cancelled && data?.termsVersion) {
                    setMeta(data);
                }
            })
            .catch(() => {
                // Keep static fallback metadata when offline or unseeded.
            });
        return () => {
            cancelled = true;
        };
    }, []);

    const switchLang = (nextLang: LegalLang) => {
        const next = new URLSearchParams(searchParams);
        if (nextLang === 'es') {
            next.set('lang', 'es');
        } else {
            next.delete('lang');
        }
        setSearchParams(next, { replace: true });
    };

    const switchDoc = (nextDoc: LegalDoc) => {
        const qs = lang === 'es' ? '?lang=es' : '';
        navigate(`/legal/${nextDoc}${qs}`);
    };

    const activeVersion =
        activeDoc === 'privacy'
            ? meta.privacyVersion
            : activeDoc === 'license'
              ? meta.licenseVersion
              : meta.termsVersion;

    const tabs: Array<{ id: LegalDoc; labelEn: string; labelEs: string; icon: typeof FileText }> = [
        { id: 'terms', labelEn: 'Terms of Service', labelEs: 'Términos de Servicio', icon: FileText },
        { id: 'privacy', labelEn: 'Privacy Policy', labelEs: 'Política de Privacidad', icon: ShieldCheck },
        { id: 'license', labelEn: 'Software License & OSS', labelEs: 'Licencia y OSS', icon: Scale },
    ];

    return (
        <div className="h-screen overflow-y-auto bg-gradient-to-br from-primary-50 via-white to-slate-50 text-slate-900">
            {/* Top Bar */}
            <header className="sticky top-0 z-20 border-b border-primary-200 bg-white/95 backdrop-blur-sm">
                <div className="mx-auto flex max-w-4xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
                    <div className="flex items-center gap-3 min-w-0">
                        <Link
                            to={user ? '/crew' : '/login'}
                            className="btn-secondary btn-sm shrink-0"
                        >
                            <ArrowLeft className="h-4 w-4" />
                            <span>{user ? (lang === 'es' ? 'Volver' : 'Back to App') : lang === 'es' ? 'Iniciar Sesión' : 'Sign In'}</span>
                        </Link>
                        <div className="hidden sm:flex items-center gap-2">
                            <div className="brand-logo w-24">
                                <img src="/logo.jpg" alt="Jentyx" />
                            </div>
                            <span className="text-sm font-semibold text-primary-900">Legal & Compliance</span>
                        </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                        {activeDoc !== 'license' && (
                            <div
                                className="inline-flex items-center rounded-lg border border-primary-200 bg-slate-50 p-0.5"
                                role="group"
                                aria-label="Language selector"
                            >
                                <Globe className="ml-2 mr-1 h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                                <button
                                    type="button"
                                    onClick={() => switchLang('en')}
                                    className={`rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                                        lang === 'en'
                                            ? 'bg-primary-600 text-white shadow-sm'
                                            : 'text-slate-600 hover:text-slate-900'
                                    }`}
                                >
                                    EN
                                </button>
                                <button
                                    type="button"
                                    onClick={() => switchLang('es')}
                                    className={`rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                                        lang === 'es'
                                            ? 'bg-primary-600 text-white shadow-sm'
                                            : 'text-slate-600 hover:text-slate-900'
                                    }`}
                                >
                                    ES
                                </button>
                            </div>
                        )}
                    </div>
                </div>
            </header>

            {/* Main Content */}
            <main className="mx-auto max-w-4xl px-4 py-6 sm:px-6 sm:py-8">
                {/* Document Header */}
                <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                    <div>
                        <p className="text-xs font-semibold uppercase tracking-wider text-primary-700">
                            Jentyx Field
                        </p>
                        <h1 className="mt-1 text-2xl font-bold text-primary-950 sm:text-3xl">
                            {activeDoc === 'terms'
                                ? lang === 'es'
                                    ? 'Términos de Servicio'
                                    : 'Terms of Service'
                                : activeDoc === 'privacy'
                                  ? lang === 'es'
                                      ? 'Política de Privacidad'
                                      : 'Privacy Policy'
                                  : 'Software License & Open-Source Notices'}
                        </h1>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="badge-primary">Version {activeVersion}</span>
                        <span className="badge-neutral">Effective {meta.effectiveDate}</span>
                    </div>
                </div>

                {/* Tab Switcher */}
                <div className="mb-6 flex flex-wrap gap-2 border-b border-slate-200 pb-3" role="tablist">
                    {tabs.map((tab) => {
                        const Icon = tab.icon;
                        const active = activeDoc === tab.id;
                        return (
                            <button
                                key={tab.id}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                onClick={() => switchDoc(tab.id)}
                                className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-sm transition-colors ${
                                    active ? 'tab-nav-active' : 'tab-nav-inactive border-slate-200 bg-white hover:bg-slate-50'
                                }`}
                            >
                                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                                <span>{lang === 'es' && tab.id !== 'license' ? tab.labelEs : tab.labelEn}</span>
                            </button>
                        );
                    })}
                </div>

                {/* Document Body */}
                <article className="card p-6 sm:p-8 space-y-6 text-slate-700 leading-relaxed">
                    {activeDoc === 'terms' && (lang === 'en' ? <TermsEn meta={meta} /> : <TermsEs meta={meta} />)}
                    {activeDoc === 'privacy' && (lang === 'en' ? <PrivacyEn meta={meta} /> : <PrivacyEs meta={meta} />)}
                    {activeDoc === 'license' && <LicenseDoc meta={meta} />}
                </article>

                <footer className="mt-8 pb-8 text-center text-xs text-slate-500">
                    <p>
                        Jentyx Field · Draft Legal Notice (Attorney Review Recommended Before Public GA) ·{' '}
                        <Link to={user ? '/crew' : '/login'} className="text-primary-700 hover:underline">
                            {user ? 'Return to Dashboard' : 'Return to Sign In'}
                        </Link>
                    </p>
                </footer>
            </main>
        </div>
    );
}

function TermsEn({ meta }: { meta: LegalMetadata }) {
    return (
        <>
            <p className="text-sm text-slate-600">
                These Terms of Service (<strong>Version {meta.termsVersion}</strong>, effective{' '}
                <strong>{meta.effectiveDate}</strong>) govern your access to and use of the Jentyx Field web
                application, WhatsApp/SMS workflows, and related services (&ldquo;Service&rdquo;). By signing in,
                accepting in-app, or confirming via WhatsApp/SMS, you agree to these Terms on behalf of yourself and,
                where authorized, your subscribing contractor organization.
            </p>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">1. AI Assistance &amp; Payroll Responsibility</h2>
                <p className="text-sm">
                    Jentyx Field uses automated AI tools — including Whisper voice transcription, Vision photo
                    analysis, automatic EN/ES translation, and conversational chat routing — as productivity aids for
                    field crews and office teams. AI outputs may contain transcription or classification errors.{' '}
                    <strong>
                        The subscribing contractor and its Office Managers remain solely responsible for reviewing,
                        verifying, and approving all work logs, timesheets, payroll exports, and Change Orders before
                        submission, billing, or payment.
                    </strong>
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">2. Optional Point-in-Time GPS Site Check</h2>
                <p className="text-sm">
                    Device location checks are strictly optional and point-in-time. Jentyx Field requests a one-time
                    browser GPS reading <strong>only</strong> when an opted-in field worker explicitly taps a
                    confirmation link at shift start or job switch. Jentyx Field{' '}
                    <strong>never performs continuous background location tracking</strong>. Workers may revoke GPS
                    consent at any time by replying <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">LOCATION OFF</code>{' '}
                    (or <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">UBICACION OFF</code>), and
                    raw coordinates are automatically purged according to the subscribing company&apos;s{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">location_retention_days</code>{' '}
                    setting.
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">3. WhatsApp / SMS Messaging &amp; Opt-Out</h2>
                <p className="text-sm">
                    By participating in Jentyx Field crew workflows over WhatsApp or SMS, you consent to receive
                    operational messages, work-log receipts, and job notifications. Standard carrier SMS and
                    WhatsApp data rates may apply. In accordance with Twilio A2P 10DLC and Meta WhatsApp Business
                    policies, you may reply <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">STOP</code>{' '}
                    at any time to opt out of messaging or{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">HELP</code> for assistance.
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">4. Customer Data Ownership &amp; Retention</h2>
                <p className="text-sm">
                    Subscribing contractors retain full ownership of all business and project records submitted through
                    the Service, including work tickets, job-site photos, voice notes, timesheets, rate cards, and
                    generated Change Order PDFs. Jentyx processes this data solely to operate, secure, and support the
                    Service on the customer&apos;s behalf.
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">5. Acceptable Use &amp; Account Security</h2>
                <p className="text-sm">
                    Users must safeguard login credentials and only log accurate work records for authorized job sites.
                    Unauthorized scraping, reverse engineering, or cross-tenant access attempts are prohibited.
                </p>
            </section>
        </>
    );
}

function TermsEs({ meta }: { meta: LegalMetadata }) {
    return (
        <>
            <p className="text-sm text-slate-600">
                Estos Términos de Servicio (<strong>Versión {meta.termsVersion}</strong>, vigentes desde{' '}
                <strong>{meta.effectiveDate}</strong>) rigen el acceso y uso de la aplicación web Jentyx Field, los
                flujos por WhatsApp/SMS y servicios relacionados (&ldquo;Servicio&rdquo;). Al iniciar sesión, aceptar en
                la aplicación o confirmar por WhatsApp/SMS, usted acepta estos Términos en su nombre y, cuando esté
                autorizado, en nombre de su empresa contratista suscriptora.
            </p>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">
                    1. Asistencia de IA y Responsabilidad de Nómina
                </h2>
                <p className="text-sm">
                    Jentyx Field utiliza herramientas automatizadas de IA — incluyendo transcripción de voz (Whisper),
                    validación de fotos (Vision), traducción automática EN/ES y enrutamiento de chat — como ayudas de
                    productividad para cuadrillas y oficina. Los resultados de IA pueden contener errores.{' '}
                    <strong>
                        El contratista suscriptor y sus Gerentes de Oficina (OM) siguen siendo los únicos responsables de
                        revisar, verificar y aprobar registros de trabajo, hojas de tiempo, exportaciones de nómina y
                        Órdenes de Cambio antes de su facturación o pago.
                    </strong>
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">
                    2. Verificación GPS Opcional y Puntual en Sitio
                </h2>
                <p className="text-sm">
                    La verificación de ubicación es estrictamente opcional y puntual. Jentyx Field solicita la ubicación
                    del dispositivo <strong>únicamente</strong> cuando un trabajador que ha dado su consentimiento toca
                    explícitamente un enlace de confirmación al iniciar turno o cambiar de obra. Jentyx Field{' '}
                    <strong>nunca realiza rastreo continuo en segundo plano</strong>. El trabajador puede revocar su
                    consentimiento en cualquier momento respondiendo{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">UBICACION OFF</code> (o{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">LOCATION OFF</code>), y las
                    coordenadas sin procesar se eliminan automáticamente según la configuración{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">location_retention_days</code>{' '}
                    de la empresa.
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">
                    3. Mensajería WhatsApp / SMS y Cancelación (Opt-Out)
                </h2>
                <p className="text-sm">
                    Al participar en los flujos de campo de Jentyx Field por WhatsApp o SMS, acepta recibir mensajes
                    operativos, recibos de registro y notificaciones de obra. Pueden aplicarse tarifas estándar de
                    operador o datos. Conforme a las políticas de Twilio A2P 10DLC y Meta WhatsApp Business, puede
                    responder <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">STOP</code> en
                    cualquier momento para cancelar mensajes o{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">HELP</code> para ayuda.
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">
                    4. Propiedad y Retención de Datos del Cliente
                </h2>
                <p className="text-sm">
                    Los contratistas suscriptores conservan la plena propiedad de todos los registros comerciales y de
                    obra enviados a través del Servicio, incluidos tickets de trabajo, fotos de obra, notas de voz,
                    hojas de tiempo y PDFs de Órdenes de Cambio. Jentyx procesa estos datos únicamente para operar,
                    proteger y dar soporte al Servicio en nombre del cliente.
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">5. Uso Aceptable y Seguridad de la Cuenta</h2>
                <p className="text-sm">
                    Los usuarios deben proteger sus credenciales y registrar únicamente trabajo real en sitios
                    autorizados. Queda prohibida la extracción automatizada no autorizada, ingeniería inversa o acceso
                    entre cuentas de distintos clientes.
                </p>
            </section>
        </>
    );
}

function PrivacyEn({ meta }: { meta: LegalMetadata }) {
    return (
        <>
            <p className="text-sm text-slate-600">
                This Privacy Policy (<strong>Version {meta.privacyVersion}</strong>, effective{' '}
                <strong>{meta.effectiveDate}</strong>) explains what information Jentyx Field collects, how we use it,
                and the controls available to office users and field workers.
            </p>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">1. Information We Collect</h2>
                <ul className="list-disc pl-5 text-sm space-y-1">
                    <li>
                        <strong>Account &amp; Roster Data:</strong> Name, email address, role (OM/SU/Foreman/Worker),
                        and phone number used for WhatsApp/SMS onboarding.
                    </li>
                    <li>
                        <strong>Field Work Records:</strong> Text logs, voice notes (audio + transcriptions), job-site
                        photos, project assignments, hours, and Change Order records.
                    </li>
                    <li>
                        <strong>Compliance Audit Records:</strong> Timestamp, legal version, channel (Web, WhatsApp,
                        SMS), and IP/User-Agent when Terms &amp; Privacy are accepted.
                    </li>
                </ul>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">
                    2. Optional Point-in-Time GPS Site Check &amp; Retention
                </h2>
                <p className="text-sm">
                    If enabled by the contractor and consented to by the worker, Jentyx Field captures a single
                    point-in-time latitude/longitude reading only when the worker explicitly opens and submits a
                    one-tap site confirmation link at shift start or job switch. We{' '}
                    <strong>do not track location continuously in the background</strong>. Workers can disable GPS checks
                    immediately by texting{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">LOCATION OFF</code> or{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">UBICACION OFF</code>. Raw
                    coordinates are automatically purged after the company&apos;s configured{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">location_retention_days</code>{' '}
                    window.
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">
                    3. AI Processing &amp; Third-Party Subprocessors
                </h2>
                <p className="text-sm">
                    To provide voice transcription, image inspection, translation, and chat assistance, Jentyx Field
                    transmits relevant media and text to vetted infrastructure and AI processors (such as Twilio for
                    WhatsApp/SMS delivery, Groq/OpenRouter for inference, and cloud database/object storage providers).
                    AI features act strictly as operational aids; contractors and Office Managers review and approve all
                    payroll and billing outputs.
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">4. WhatsApp / SMS Communications &amp; Opt-Out</h2>
                <p className="text-sm">
                    Message frequency depends on active crew reporting. Carrier and data rates may apply. Reply{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">STOP</code> to opt out or{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">HELP</code> for support at
                    any time.
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">5. Customer Data Ownership &amp; Access</h2>
                <p className="text-sm">
                    Your organization retains ownership of its tickets, photos, audio notes, timesheets, and Change
                    Order PDFs. We isolate company tenants using scoped access controls and never sell customer data to
                    third parties.
                </p>
            </section>
        </>
    );
}

function PrivacyEs({ meta }: { meta: LegalMetadata }) {
    return (
        <>
            <p className="text-sm text-slate-600">
                Esta Política de Privacidad (<strong>Versión {meta.privacyVersion}</strong>, vigente desde{' '}
                <strong>{meta.effectiveDate}</strong>) explica qué información recopila Jentyx Field, cómo la utiliza y
                qué controles tienen los usuarios de oficina y trabajadores de campo.
            </p>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">1. Información que Recopilamos</h2>
                <ul className="list-disc pl-5 text-sm space-y-1">
                    <li>
                        <strong>Datos de Cuenta y Cuadrilla:</strong> Nombre, correo electrónico, rol
                        (OM/SU/Capataz/Trabajador) y número de teléfono para WhatsApp/SMS.
                    </li>
                    <li>
                        <strong>Registros de Trabajo en Campo:</strong> Mensajes de texto, notas de voz (audio y
                        transcripción), fotos de obra, proyectos asignados, horas y Órdenes de Cambio.
                    </li>
                    <li>
                        <strong>Auditoría de Cumplimiento:</strong> Fecha/hora, versión legal, canal (Web, WhatsApp,
                        SMS) e IP/User-Agent al aceptar Términos y Privacidad.
                    </li>
                </ul>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">
                    2. Verificación GPS Opcional, Puntual y Retención
                </h2>
                <p className="text-sm">
                    Si el contratista lo habilita y el trabajador da su consentimiento, Jentyx Field captura una lectura
                    puntual de latitud/longitud únicamente cuando el trabajador abre y envía explícitamente el enlace de
                    confirmación al iniciar turno o cambiar de obra. <strong>No realizamos rastreo continuo en segundo plano</strong>.
                    Puede desactivar las verificaciones GPS en cualquier momento enviando{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">UBICACION OFF</code> o{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">LOCATION OFF</code>. Las
                    coordenadas sin procesar se purgan automáticamente según{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">location_retention_days</code>.
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">
                    3. Procesamiento con IA y Responsabilidad de Nómina
                </h2>
                <p className="text-sm">
                    Para transcripción de voz, inspección de fotos, traducción y asistencia en chat, Jentyx Field envía
                    contenido relevante a proveedores autorizados (como Twilio para WhatsApp/SMS y Groq/OpenRouter para
                    inferencia de IA). La IA actúa como ayuda operativa; el contratista y el Gerente de Oficina revisan y
                    aprueban toda nómina y facturación.
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">4. Comunicaciones WhatsApp / SMS y Baja</h2>
                <p className="text-sm">
                    Pueden aplicarse tarifas de mensajería y datos. Responda{' '}
                    <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">STOP</code> para darse de baja
                    o <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-mono">HELP</code> para recibir
                    ayuda en cualquier momento.
                </p>
            </section>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">5. Propiedad de los Datos del Cliente</h2>
                <p className="text-sm">
                    Su empresa conserva la propiedad de sus tickets, fotos, notas de voz, hojas de tiempo y PDFs de
                    Órdenes de Cambio. Aislamos los datos de cada empresa contratista y nunca vendemos datos de
                    clientes a terceros.
                </p>
            </section>
        </>
    );
}

function LicenseDoc({ meta }: { meta: LegalMetadata }) {
    return (
        <>
            <p className="text-sm text-slate-600">
                Jentyx Field Commercial Subscription End-User License Agreement (<strong>Version {meta.licenseVersion}</strong>,
                effective <strong>{meta.effectiveDate}</strong>) and Third-Party Open-Source Software Notices.
            </p>

            <section className="space-y-2">
                <h2 className="text-lg font-bold text-primary-950">Commercial Software License (EULA Summary)</h2>
                <p className="text-sm">
                    Copyright &copy; {new Date().getFullYear()} Jentyx. All rights reserved. Jentyx Field is proprietary
                    commercial software licensed solely to active subscribers for internal construction field operations,
                    timekeeping, and project documentation.
                </p>
                <ul className="list-disc pl-5 text-sm space-y-1">
                    <li>
                        <strong>Grant of License:</strong> Non-exclusive, non-transferable, revocable right for
                        authorized Office Managers, Super Users, Foremen, and Crew Members within an active tenant to
                        access the web portal and WhatsApp/SMS workflows.
                    </li>
                    <li>
                        <strong>Restrictions:</strong> You may not copy, resell, sublicense, distribute, decompile, or
                        reverse engineer the software or circumvent tenant isolation or rate-limit protections.
                    </li>
                    <li>
                        <strong>Customer Content:</strong> Your company retains ownership of all tickets, photos, audio
                        notes, timesheets, and Change Order PDFs uploaded or generated via Jentyx Field.
                    </li>
                    <li>
                        <strong>Disclaimer &amp; Operational Review:</strong> AI transcription, photo checks, and routing
                        are provided &ldquo;as is&rdquo; as productivity aids; subscribers must review and approve all
                        payroll and billing outputs.
                    </li>
                </ul>
            </section>

            <section className="space-y-3">
                <h2 className="text-lg font-bold text-primary-950">Third-Party Open-Source Software Notices</h2>
                <p className="text-sm text-slate-600">
                    Jentyx Field incorporates open-source libraries under their respective licenses, listed below for
                    attribution and compliance.
                </p>
                <div className="overflow-x-auto rounded-lg border border-slate-200">
                    <table className="min-w-full divide-y divide-slate-200 text-sm">
                        <thead className="bg-slate-50">
                            <tr>
                                <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                    Package
                                </th>
                                <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                    Version
                                </th>
                                <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                    License
                                </th>
                                <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                                    Purpose
                                </th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200 bg-white">
                            {OSS_NOTICES.map((item) => (
                                <tr key={item.name} className="hover:bg-slate-50/80">
                                    <td className="px-4 py-2.5 font-medium text-slate-900">{item.name}</td>
                                    <td className="px-4 py-2.5 font-mono text-xs text-slate-600">{item.version}</td>
                                    <td className="px-4 py-2.5">
                                        <span className="badge-neutral">{item.license}</span>
                                    </td>
                                    <td className="px-4 py-2.5 text-slate-600">{item.purpose}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </section>
        </>
    );
}
