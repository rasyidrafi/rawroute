export interface ResetForecast {
  next24?: number
  next48?: number
  confidence?: string
}

export interface ResetRadar {
  updatedAt?: string
  lastGlobal?: string
  lastBanked?: string
  bankedNotice?: { state: "announced" | "arriving"; at: string }
  global?: ResetForecast
  combined?: ResetForecast
  signal?: string
  stale: boolean
}
