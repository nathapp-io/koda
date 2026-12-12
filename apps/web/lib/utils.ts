import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

const VALID_HEX_REGEX = /^#[0-9A-F]{6}$/

export function isValidColor(color: string): boolean {
  return VALID_HEX_REGEX.test(color)
}

export function getSafeColor(color: string, fallback: string = '#E5E7EB'): string {
  return isValidColor(color) ? color : fallback
}

export function normalizeHexColor(color: string): string {
  const hasPrefix = color.startsWith('#')
  let hex = color.replace(/[^0-9a-fA-F]/g, '')
  
  if (hex.length < 3) {
    hex = hex.padEnd(3, '0')
  }
  
  if (hex.length === 3) {
    if (hasPrefix) {
      hex = hex.split('').map(c => c + c).join('')
    } else {
      hex = (hex + '000').slice(0, 6)
    }
  }
  
  hex = hex.padEnd(6, '0').slice(0, 6)
  
  return `#${hex.toUpperCase()}`
}
