import { ReactNode, useEffect, useState } from 'react';
import { Header } from './Header';
import { Sidebar } from './Sidebar';
import { MobileFieldNav } from './FieldNav';
import { DispatcherChatBar } from './DispatcherChatBar';

interface LayoutProps {
    children: ReactNode;
    showBilling?: boolean;
}

const CHAT_OPEN_KEY = 'jtx_dispatcher_chat_open';

export function Layout({ children, showBilling }: LayoutProps) {
    const [mobileNavOpen, setMobileNavOpen] = useState(false);
    const [chatOpen, setChatOpen] = useState(() => {
        try {
            return localStorage.getItem(CHAT_OPEN_KEY) === 'true';
        } catch {
            return false;
        }
    });

    useEffect(() => {
        try {
            localStorage.setItem(CHAT_OPEN_KEY, String(chatOpen));
        } catch {
            /* ignore storage errors */
        }
    }, [chatOpen]);

    return (
        <div className="h-screen max-h-screen bg-primary-50 flex flex-col overflow-hidden print:h-auto print:max-h-none print:bg-white print:overflow-visible print:block">
            <Header
                onToggleMenu={() => setMobileNavOpen(open => !open)}
                menuOpen={mobileNavOpen}
                onToggleChat={() => setChatOpen(open => !open)}
                chatOpen={chatOpen}
                showBilling={showBilling}
            />
            <div className="flex pt-14 flex-1 min-h-0 overflow-hidden print:pt-0 print:overflow-visible print:block">
                <Sidebar open={mobileNavOpen} onClose={() => setMobileNavOpen(false)} />
                {/* Main container */}
                <main className={`flex-1 ml-0 md:ml-64 ${chatOpen ? 'xl:mr-96' : ''} flex flex-col h-full min-h-0 overflow-y-auto transition-all duration-300 print:ml-0 print:mr-0 print:h-auto print:max-h-none print:overflow-visible print:p-0 print:block`}>
                    <MobileFieldNav />
                    {/* Inner content container */}
                    <div className="flex-1 flex flex-col min-h-0 px-3 sm:px-6 pb-8 print:p-0 print:overflow-visible print:block">
                        {children}
                    </div>
                </main>
                <DispatcherChatBar open={chatOpen} onClose={() => setChatOpen(false)} />
            </div>
        </div>
    );
}
