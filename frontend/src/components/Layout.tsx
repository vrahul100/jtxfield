import { ReactNode, useState } from 'react';
import { Header } from './Header';
import { Sidebar } from './Sidebar';
import { PipelineStepper } from './PipelineStepper';

interface LayoutProps {
    children: ReactNode;
}

export function Layout({ children }: LayoutProps) {
    const [mobileNavOpen, setMobileNavOpen] = useState(false);

    return (
        <div className="h-screen max-h-screen bg-slate-100 flex flex-col overflow-hidden print:h-auto print:max-h-none print:bg-white print:overflow-visible print:block">
            <Header onToggleMenu={() => setMobileNavOpen(open => !open)} />
            <div className="flex pt-14 flex-1 min-h-0 overflow-hidden print:pt-0 print:overflow-visible print:block">
                <Sidebar open={mobileNavOpen} onClose={() => setMobileNavOpen(false)} />
                {/* Main container */}
                <main className="flex-1 ml-0 md:ml-64 flex flex-col h-full min-h-0 overflow-y-auto transition-all duration-300 print:ml-0 print:h-auto print:max-h-none print:overflow-visible print:p-0 print:block">
                    {/* Stepper container — mobile only; desktop uses the sidebar Field Pipeline */}
                    <div className="px-3 sm:px-6 pt-2 pb-1 flex-shrink-0 bg-slate-100 print:hidden md:hidden">
                        <PipelineStepper />
                    </div>
                    {/* Inner content container */}
                    <div className="flex-1 flex flex-col min-h-0 px-3 sm:px-6 pb-8 print:p-0 print:overflow-visible print:block">
                        {children}
                    </div>
                </main>
            </div>
        </div>
    );
}
