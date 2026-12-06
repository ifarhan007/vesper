/**
 * A dot-matrix world map, and where on it this machine is.
 *
 * The map is drawn from a coarse table of "which longitudes are land at this
 * latitude" rather than shipped as an image: it is a few hundred numbers, it
 * scales to any size without blurring, and it takes the interface colour like
 * every other stroke on the page. Accuracy is that of a departures board —
 * continents are recognisable, coastlines are not to be navigated by.
 */

/** Plate carrée: one unit per degree, 80°N at the top, 60°S at the bottom. */
export const MAP_W = 360
export const MAP_H = 140

export function project(lat: number, lon: number): [number, number] {
  return [lon + 180, 80 - lat]
}

/** [band centre latitude, [west, east] land spans in degrees]. Bands are 5° tall. */
const BANDS: [number, [number, number][]][] = [
  [77.5, [[-110, -80], [-70, -20], [15, 25], [55, 68], [95, 110]]],
  [72.5, [[-125, -75], [-55, -22], [22, 30], [52, 58], [70, 130], [135, 150]]],
  [67.5, [[-180, -170], [-165, -62], [-52, -25], [13, 180]]],
  [62.5, [[-165, -95], [-78, -65], [-50, -42], [-23, -14], [5, 165], [165, 175]]],
  [57.5, [[-160, -153], [-136, -93], [-77, -61], [-6, -2], [8, 18], [21, 140], [156, 163]]],
  [52.5, [[-128, -56], [-10, 1], [4, 140], [142, 143], [156, 158]]],
  [47.5, [[-124, -53], [-2, 48], [53, 140], [142, 143]]],
  [42.5, [[-124, -70], [-9, 3], [11, 14], [16, 28], [41.5, 48], [52, 131], [140, 145]]],
  [37.5, [[-122, -76], [-9, 0], [13, 16], [21, 24], [27, 49], [54, 122], [126, 129], [137, 141]]],
  [32.5, [[-117, -81], [-9, 15], [20, 23], [35, 121], [130, 132]]],
  [27.5, [[-114, -112], [-110, -97], [-82, -80], [-13, 34], [36, 50], [52, 120]]],
  [22.5, [[-106, -97], [-90, -87], [-84, -76], [-17, 37], [39, 59], [69, 116], [120, 121]]],
  [17.5, [[-102, -84], [-74, -69], [-16, 38], [43, 55], [73, 83], [95, 108], [120, 122]]],
  [12.5, [[-87, -83], [-16, 51], [75, 80], [99, 109], [122, 125]]],
  [7.5, [[-83, -53], [-12, 49], [80, 81], [99, 101], [116, 118], [124, 126]]],
  [2.5, [[-78, -50], [9, 45], [97, 104], [109, 118], [121, 128]]],
  [-2.5, [[-80, -44], [9, 41], [100, 105], [110, 117], [120, 123], [131, 141]]],
  [-7.5, [[-79, -35], [13, 39], [106, 114], [138, 147]]],
  [-12.5, [[-76, -38], [13, 40], [48, 50], [130, 137], [142, 144]]],
  [-17.5, [[-73, -39], [12, 38], [44, 50], [123, 146]]],
  [-22.5, [[-70, -41], [14, 35], [43.5, 48], [114, 150]]],
  [-27.5, [[-71, -48], [15, 33], [114, 153]]],
  [-32.5, [[-71.5, -52], [18, 29], [116, 126], [134, 152]]],
  [-37.5, [[-73, -57], [140, 150], [175, 178]]],
  [-42.5, [[-74, -63], [145, 148], [171, 174]]],
  [-47.5, [[-75, -66]]],
  [-52.5, [[-74, -69]]],
]

/** Dot pitch in degrees. Half a band, so every band draws two rows. */
const STEP = 2.5

function buildLand(): string {
  let d = ''
  for (const [centre, spans] of BANDS) {
    for (const lat of [centre + STEP / 2, centre - STEP / 2]) {
      for (let lon = -180 + STEP / 2; lon < 180; lon += STEP) {
        if (!spans.some(([west, east]) => lon >= west && lon <= east)) continue
        const [x, y] = project(lat, lon)
        // A zero-length stroke with round caps is a dot — and one path of two
        // thousand of them is far cheaper than two thousand circles.
        d += `M${x} ${y}h.01`
      }
    }
  }
  return d
}

export const LAND_PATH = buildLand()

export type Place = {
  city: string
  /** ISO country code, or '' when the zone is not in the table. */
  code: string
  country: string
  lat: number
  lon: number
}

/** IANA zone -> where its name-city is. Covers the zones most machines are in. */
const ZONES: Record<string, [string, string, string, number, number]> = {
  'Asia/Dhaka': ['Dhaka', 'BD', 'Bangladesh', 23.8, 90.4],
  'Asia/Kolkata': ['Kolkata', 'IN', 'India', 22.6, 88.4],
  'Asia/Calcutta': ['Kolkata', 'IN', 'India', 22.6, 88.4],
  'Asia/Karachi': ['Karachi', 'PK', 'Pakistan', 24.9, 67.0],
  'Asia/Kathmandu': ['Kathmandu', 'NP', 'Nepal', 27.7, 85.3],
  'Asia/Colombo': ['Colombo', 'LK', 'Sri Lanka', 6.9, 79.9],
  'Asia/Dubai': ['Dubai', 'AE', 'United Arab Emirates', 25.2, 55.3],
  'Asia/Riyadh': ['Riyadh', 'SA', 'Saudi Arabia', 24.7, 46.7],
  'Asia/Tehran': ['Tehran', 'IR', 'Iran', 35.7, 51.4],
  'Asia/Bangkok': ['Bangkok', 'TH', 'Thailand', 13.8, 100.5],
  'Asia/Jakarta': ['Jakarta', 'ID', 'Indonesia', -6.2, 106.8],
  'Asia/Singapore': ['Singapore', 'SG', 'Singapore', 1.35, 103.8],
  'Asia/Kuala_Lumpur': ['Kuala Lumpur', 'MY', 'Malaysia', 3.1, 101.7],
  'Asia/Manila': ['Manila', 'PH', 'Philippines', 14.6, 121.0],
  'Asia/Hong_Kong': ['Hong Kong', 'HK', 'Hong Kong', 22.3, 114.2],
  'Asia/Shanghai': ['Shanghai', 'CN', 'China', 31.2, 121.5],
  'Asia/Tokyo': ['Tokyo', 'JP', 'Japan', 35.7, 139.7],
  'Asia/Seoul': ['Seoul', 'KR', 'South Korea', 37.6, 127.0],
  'Australia/Sydney': ['Sydney', 'AU', 'Australia', -33.9, 151.2],
  'Australia/Melbourne': ['Melbourne', 'AU', 'Australia', -37.8, 145.0],
  'Australia/Perth': ['Perth', 'AU', 'Australia', -31.95, 115.9],
  'Pacific/Auckland': ['Auckland', 'NZ', 'New Zealand', -36.8, 174.8],
  'Europe/London': ['London', 'GB', 'United Kingdom', 51.5, -0.1],
  'Europe/Dublin': ['Dublin', 'IE', 'Ireland', 53.3, -6.3],
  'Europe/Paris': ['Paris', 'FR', 'France', 48.9, 2.35],
  'Europe/Berlin': ['Berlin', 'DE', 'Germany', 52.5, 13.4],
  'Europe/Madrid': ['Madrid', 'ES', 'Spain', 40.4, -3.7],
  'Europe/Rome': ['Rome', 'IT', 'Italy', 41.9, 12.5],
  'Europe/Amsterdam': ['Amsterdam', 'NL', 'Netherlands', 52.4, 4.9],
  'Europe/Stockholm': ['Stockholm', 'SE', 'Sweden', 59.3, 18.1],
  'Europe/Moscow': ['Moscow', 'RU', 'Russia', 55.8, 37.6],
  'Europe/Istanbul': ['Istanbul', 'TR', 'Türkiye', 41.0, 29.0],
  'Africa/Cairo': ['Cairo', 'EG', 'Egypt', 30.0, 31.2],
  'Africa/Lagos': ['Lagos', 'NG', 'Nigeria', 6.5, 3.4],
  'Africa/Nairobi': ['Nairobi', 'KE', 'Kenya', -1.3, 36.8],
  'Africa/Johannesburg': ['Johannesburg', 'ZA', 'South Africa', -26.2, 28.0],
  'America/New_York': ['New York', 'US', 'United States', 40.7, -74.0],
  'America/Chicago': ['Chicago', 'US', 'United States', 41.9, -87.6],
  'America/Denver': ['Denver', 'US', 'United States', 39.7, -105.0],
  'America/Los_Angeles': ['Los Angeles', 'US', 'United States', 34.1, -118.2],
  'America/Toronto': ['Toronto', 'CA', 'Canada', 43.7, -79.4],
  'America/Vancouver': ['Vancouver', 'CA', 'Canada', 49.3, -123.1],
  'America/Mexico_City': ['Mexico City', 'MX', 'Mexico', 19.4, -99.1],
  'America/Sao_Paulo': ['São Paulo', 'BR', 'Brazil', -23.6, -46.6],
  'America/Argentina/Buenos_Aires': ['Buenos Aires', 'AR', 'Argentina', -34.6, -58.4],
  'America/Bogota': ['Bogotá', 'CO', 'Colombia', 4.7, -74.1],
  'America/Lima': ['Lima', 'PE', 'Peru', -12.0, -77.0],
}

/**
 * Where this machine says it is, from its time zone alone.
 *
 * Deliberately not geolocation: that needs a permission prompt and an answer
 * from a network service, for a dot on a decorative map. The zone is already
 * known to the page and is accurate to the city it is named after. A zone that
 * is not in the table still gets a sensible dot — its longitude follows from
 * its offset from UTC, fifteen degrees to the hour.
 */
export function localPlace(): Place {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
  const known = ZONES[zone]
  if (known) {
    const [city, code, country, lat, lon] = known
    return { city, code, country, lat, lon }
  }
  const city = (zone.split('/').pop() ?? '').replace(/_/g, ' ') || 'Local'
  const hoursEast = -new Date().getTimezoneOffset() / 60
  return { city, code: '', country: '', lat: 25, lon: Math.max(-175, Math.min(175, hoursEast * 15)) }
}
