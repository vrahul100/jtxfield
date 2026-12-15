/** @type {import('tailwindcss').Config} */
export default {
    content: [
        "./index.html",
        "./src/**/*.{js,ts,jsx,tsx}",
    ],
    theme: {
        extend: {
            fontFamily: {
                sans: ['"Public Sans"', 'system-ui', '-apple-system', 'BlinkMacSystemFont', '"Segoe UI"', 'sans-serif'],
            },
            fontSize: {
                base: '1.125rem', // 18px
            },
            colors: {
                primary: {
                    50: '#EFF6FF',
                    100: '#E0EDFF',
                    200: '#C5DBFF',
                    300: '#9CBFFF',
                    400: '#659AFF',
                    500: '#3478F6',
                    600: '#0758DD',
                    700: '#1249B4',
                    800: '#103B91',
                    900: '#12316E',
                    950: '#10234A',
                },
                accent: {
                    50: '#FFF5EB',
                    100: '#FFE7D1',
                    200: '#FFCEAA',
                    300: '#FFC078',
                    400: '#FFAE54',
                    500: '#FF8A1F',
                    600: '#E65A00',
                    700: '#B34307',
                    800: '#92360C',
                    900: '#702C10',
                    950: '#48200F',
                },
            },
        },
    },
    plugins: [],
}
