import type { Config } from "tailwindcss";
import animate from "tailwindcss-animate";

/**
 * Design tokens are copied from the Orion app (tailwind.config.ts / globals.css)
 * so MiniMail shares its look. `unread` is the one MiniMail-specific token.
 */
const config: Config = {
  darkMode: "class",
  content: ["./src/renderer/index.html", "./src/renderer/src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["var(--font-sans)", "sans-serif"],
      },
      colors: {
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        sidebar: {
          DEFAULT: "hsl(var(--sidebar-background))",
          foreground: "hsl(var(--sidebar-foreground))",
          primary: "hsl(var(--sidebar-primary))",
          "primary-foreground": "hsl(var(--sidebar-primary-foreground))",
          accent: "hsl(var(--sidebar-accent))",
          "accent-foreground": "hsl(var(--sidebar-accent-foreground))",
          border: "hsl(var(--sidebar-border))",
          ring: "hsl(var(--sidebar-ring))",
        },
        chart: {
          "1": "hsl(var(--chart-1))",
          "2": "hsl(var(--chart-2))",
          "3": "hsl(var(--chart-3))",
          "4": "hsl(var(--chart-4))",
          "5": "hsl(var(--chart-5))",
        },
        unread: "hsl(var(--unread))",
        /** The plastic itself, and a key's face while hovered (see `globals.css`). */
        plastic: "hsl(var(--background))",
        face: "var(--face-hover)",
        amber: "hsl(var(--amber))",
        purple: "hsl(var(--purple))",
        success: "hsl(var(--success))",
      },
      /** The raised steps of the plastic look; `shadow-glow` is the keyboard focus. */
      boxShadow: {
        "raise-1": "var(--raise-1)",
        "raise-2": "var(--raise-2)",
        "raise-3": "var(--raise-3)",
        pressed: "var(--pressed)",
        stamped: "var(--stamped)",
        glow: "var(--glow)",
        "raise-1-glow": "var(--raise-1), var(--glow)",
        "raise-2-glow": "var(--raise-2), var(--glow)",
        "raise-3-glow": "var(--raise-3), var(--glow)",
        overlay: "var(--overlay)",
        float: "var(--float)",
      },
      /** sm / md / lg share one base radius (see `globals.css` --radius), as in Orion. */
      borderRadius: {
        lg: "var(--radius)",
        md: "var(--radius)",
        sm: "var(--radius)",
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
      },
    },
  },
  plugins: [animate],
};

export default config;
