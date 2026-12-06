/**
 * Quick facts VESPER should not have to search the web for.
 *
 * Weather was the obvious one. Asked "what's the weather", the model used to
 * reach for a web search, read a forecast page and summarise it: several
 * seconds and a page of tokens for two numbers. Open-Meteo answers the same
 * question in a few hundred milliseconds, needs no key, and returns numbers
 * rather than a page to interpret.
 *
 * Only the place name leaves the PC, to Open-Meteo, and only when asked.
 */

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

const GEO = 'https://geocoding-api.open-meteo.com/v1/search'
const FORECAST = 'https://api.open-meteo.com/v1/forecast'

/** Where "the weather" means when no place is named: VESPER_WEATHER_PLACE, else the dashboard's location. */
export const HOME_PLACE = () =>
  (process.env.VESPER_WEATHER_PLACE || process.env.VITE_VESPER_LOCATION || '').trim()

/** WMO weather codes, in words he can say. */
const SKY = {
  0: 'clear',
  1: 'mostly clear',
  2: 'partly cloudy',
  3: 'overcast',
  45: 'foggy',
  48: 'foggy, with rime',
  51: 'light drizzle',
  53: 'drizzle',
  55: 'heavy drizzle',
  56: 'freezing drizzle',
  57: 'freezing drizzle',
  61: 'light rain',
  63: 'rain',
  65: 'heavy rain',
  66: 'freezing rain',
  67: 'freezing rain',
  71: 'light snow',
  73: 'snow',
  75: 'heavy snow',
  77: 'snow grains',
  80: 'light showers',
  81: 'showers',
  82: 'violent showers',
  85: 'snow showers',
  86: 'heavy snow showers',
  95: 'thunderstorms',
  96: 'thunderstorms with hail',
  99: 'thunderstorms with heavy hail',
}
const sky = (code) => SKY[code] ?? 'unsettled'

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/** Place name -> { name, lat, lon }, or null. */
async function locate(place) {
  const q = new URL(GEO)
  q.searchParams.set('name', place)
  q.searchParams.set('count', '1')
  q.searchParams.set('format', 'json')
  const hit = (await getJson(q)).results?.[0]
  if (!hit) return null
  const where = [hit.name, hit.feature_code === 'PCLI' ? '' : hit.country].filter(Boolean).join(', ')
  return { name: where, lat: hit.latitude, lon: hit.longitude }
}

const DAY = new Intl.DateTimeFormat('en-GB', { weekday: 'long' })

/** A short plain-text report the model can read straight from. */
export async function weather(place, days = 3) {
  const name = String(place || HOME_PLACE()).trim()
  if (!name) return 'No place was given and no home location is set. Ask which town or city.'
  const loc = await locate(name)
  if (!loc) return `No place called "${name}" was found.`

  const q = new URL(FORECAST)
  q.searchParams.set('latitude', String(loc.lat))
  q.searchParams.set('longitude', String(loc.lon))
  q.searchParams.set('current', 'temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m')
  q.searchParams.set('daily', 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset')
  q.searchParams.set('timezone', 'auto')
  q.searchParams.set('forecast_days', String(Math.max(1, Math.min(7, Math.round(days) || 3))))
  const w = await getJson(q)

  const c = w.current
  const lines = [
    `${loc.name}, now: ${sky(c.weather_code)}, ${Math.round(c.temperature_2m)}°C ` +
      `(feels like ${Math.round(c.apparent_temperature)}°C), humidity ${c.relative_humidity_2m}%, ` +
      `wind ${Math.round(c.wind_speed_10m)} km/h.`,
  ]
  const d = w.daily
  d.time.forEach((date, i) => {
    const label = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : DAY.format(new Date(`${date}T12:00:00`))
    const rain = d.precipitation_probability_max?.[i]
    lines.push(
      `${label}: ${sky(d.weather_code[i])}, ${Math.round(d.temperature_2m_min[i])} to ${Math.round(d.temperature_2m_max[i])}°C` +
        (rain != null ? `, ${rain}% chance of rain` : '') +
        (i === 0 ? `; sunrise ${d.sunrise[0].slice(11)}, sunset ${d.sunset[0].slice(11)}` : '') +
        '.',
    )
  })
  return lines.join('\n')
}

export function infoServer() {
  return createSdkMcpServer({
    name: 'vesper_info',
    version: '1.0.0',
    instructions: 'Quick lookups that do not need a web search, such as the weather.',
    alwaysLoad: true,
    tools: [
      tool(
        'weather',
        'Current weather and the forecast for a place, in a few lines. Use this rather than ' +
          'a web search for any weather question, including inside a morning briefing. Leave ' +
          `place empty for the user's home${HOME_PLACE() ? ` (${HOME_PLACE()})` : ''}.`,
        {
          place: z.string().optional().describe('A town, city or country. Empty means home.'),
          days: z.number().optional().describe('Days of forecast, 1 to 7. Default 3.'),
        },
        async (a) => {
          try {
            return { content: [{ type: 'text', text: await weather(a.place, a.days ?? 3) }] }
          } catch (err) {
            return { isError: true, content: [{ type: 'text', text: `The weather service did not answer (${err.message}).` }] }
          }
        },
      ),
    ],
  })
}
