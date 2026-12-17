import { ReactNode, useState } from 'react';
import { Header } from './Header';
import { Sidebar } from './Sidebar';
import { MobileFieldNav } from './FieldNav';
import { useDispatcherChat } from '../hooks/useDispatcherChat';

interface LayoutProps {
    children: ReactNode;
    showBilling?: boolean;
}

export function Layout({ children, showBilling }: LayoutProps) {
    const [mobileNavOpen, setMobileNavOpen] = useState(false);
    const { chatOpen, toggleChat } = useDispatcherChat();

    return (
        <div className="h-screen max-h-screen bg-primary-50 flex flex-col overflow-hidden print:h-auto print:max-h-none print:bg-white print:overflow-visible print:block">
            <Header
                onToggleMenu={() => setMobileNavOpen(open => !open)}
                menuOpen={mobileNavOpen}
                onToggleChat={toggleChat}
                chatOpen={chatOpen}
                showBilling={showBilling}
            />
            <div className="flex pt-14 flex-1 min-h-0 overflow-hidden print:pt-0 print:overflow-visible print:block">
                <Sidebar open={mobileNavOpen} onClose={() => setMobileNavOpen(false)} />
                {/* Main container */}
                <main className={`flex-1 ml-0 md:ml-64 ${chatOpen ? 'xl:mr-[27rem]' : ''} flex flex-col h-full min-h-0 overflow-y-auto transition-all duration-300 print:ml-0 print:mr-0 print:h-auto print:max-h-none print:overflow-visible print:p-0 print:block`}>
                    <MobileFieldNav />
                    {/* Inner content container — single canonical padding across all pages */}
                    <div className="flex-1 flex flex-col min-h-0 w-full px-4 sm:px-6 lg:px-8 pt-5 pb-8 print:p-0 print:overflow-visible print:block">
                        {children}
                    </div>
                </main>
            </div>
        </div>
    );
}
