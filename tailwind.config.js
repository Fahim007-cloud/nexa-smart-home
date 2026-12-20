/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        nexa: {
          black: '#101010',
          gold: '#D4AF37',
          white: '#FFFFFF',
        },
        ink: {
          950: '#101010',
          900: '#151515',
          800: '#1D1D1D',
          700: '#292929',
          600: '#434343',
          500: '#66635D',
          400: '#918D84',
          300: '#B8B3A8',
          200: '#DBD6CC',
          100: '#ECE8E0',
          50: '#F7F5F0',
        },
        gold: {
          DEFAULT: '#D4AF37',
          light: '#E5C661',
          dark: '#A8862A',
          50: '#FBF6E8',
          100: '#F5ECCF',
          200: '#EAD9A3',
          300: '#DFC577',
          400: '#D4AF37',
          500: '#B8952D',
          600: '#997B24',
          700: '#755E1B',
        },
      },
      fontFamily: {
        sans: ['"DM Sans"', '"Segoe UI"', 'sans-serif'],
        display: ['"Sora"', '"Segoe UI"', 'sans-serif'],
      },
      boxShadow: {
        premium: '0 28px 70px -38px rgba(0, 0, 0, 0.6)',
        'gold-glow': '0 16px 44px -20px rgba(212, 175, 55, 0.65)',
      },
      keyframes: {
        'fade-up': {
          '0%': { opacity: '0', transform: 'translateY(10px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        'fade-in': {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        'scale-in': {
          '0%': { opacity: '0', transform: 'scale(0.97)' },
          '100%': { opacity: '1', transform: 'scale(1)' },
        },
      },
      animation: {
        'fade-up': 'fade-up 0.45s cubic-bezier(0.22, 1, 0.36, 1) both',
        'fade-in': 'fade-in 0.3s ease both',
        'scale-in': 'scale-in 0.25s cubic-bezier(0.22, 1, 0.36, 1) both',
      },
    },
  },
  plugins: [],
}
