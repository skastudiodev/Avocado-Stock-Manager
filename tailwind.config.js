/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        avocado: {
          50: '#f3faf0',
          100: '#e3f5dd',
          200: '#c8eabf',
          300: '#9fd994',
          400: '#6fc063',
          500: '#4aa53e',
          600: '#37862e',
          700: '#2d6a26',
          800: '#275522',
          900: '#22471e',
          950: '#0e2710',
        },
        // Windows 11 Fluent / Mica palette
        fluent: {
          bg: '#f3f3f3',
          bgSubtle: '#fafafa',
          bgLayer: '#f9f9f9',
          card: '#ffffff',
          stroke: '#e5e5e5',
          strokeStrong: '#d1d1d1',
          text: '#1b1b1b',
          textSecondary: '#5d5d5d',
          textTertiary: '#8a8a8a',
          accent: '#37862e',
          accentHover: '#2d6a26',
          accentPressed: '#275522',
          accentSubtle: '#e3f5dd',
          accentSecondary: '#e8f5e3',
        },
      },
      fontFamily: {
        sans: [
          '"Segoe UI Variable"',
          '"Segoe UI"',
          'system-ui',
          '-apple-system',
          '"Helvetica Neue"',
          'Arial',
          'sans-serif',
        ],
      },
      boxShadow: {
        fluent: '0 2px 4px rgba(0, 0, 0, 0.04), 0 1px 2px rgba(0, 0, 0, 0.06)',
        'fluent-md': '0 4px 8px rgba(0, 0, 0, 0.08), 0 2px 4px rgba(0, 0, 0, 0.04)',
        'fluent-lg': '0 8px 16px rgba(0, 0, 0, 0.10), 0 4px 8px rgba(0, 0, 0, 0.06)',
      },
      borderRadius: {
        fluent: '8px',
        'fluent-lg': '12px',
      },
    },
  },
  plugins: [],
}
