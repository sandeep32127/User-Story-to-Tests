import express from 'express'
import fetch from 'node-fetch'

export const jiraRouter = express.Router()

/**
 * Convert Atlassian 'storage' doc object (type: 'doc') to plain text.
 * Preserves hardBreaks as newlines and concatenates paragraph/text content.
 */
function storageDocToPlainText(doc: any): string {
  if (!doc || typeof doc !== 'object') return String(doc || '')
  const parts: string[] = []

  function walk(node: any) {
    if (!node) return
    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }
    const t = node.type
    if (t === 'text' && typeof node.text === 'string') {
      parts.push(node.text)
    } else if (t === 'hardBreak') {
      parts.push('\n')
    } else if (node.content) {
      walk(node.content)
      if (t === 'paragraph' || t === 'heading') {
        parts.push('\n\n')
      }
    }
  }

  walk(doc.content ?? doc)
  return parts.join('').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Extract Acceptance Criteria block from a storage doc or plain text description.
 * Returns a concatenated string or null if not found.
 */
function extractAcceptanceCriteriaFromDescription(desc: any): string | null {
  if (!desc) return null

  // If storage doc object, convert to array of block texts and look for heading
  if (typeof desc === 'object' && Array.isArray(desc.content)) {
    const blocks = desc.content.map((blk: any) => storageDocToPlainText({ content: [blk] }).trim())

    const idx = blocks.findIndex((b: string) => /acceptance criteria[:\s]*$/i.test(b) || /^acceptance criteria[:\s]*$/i.test(b))
    if (idx !== -1) {
      const lines: string[] = []
      for (let i = idx + 1; i < blocks.length; i++) {
        const b = blocks[i]
        if (!b) break
        if (/^[A-Z][\w\s]{1,50}:$/.test(b) && !/acceptance criteria/i.test(b)) break
        lines.push(b)
      }
      if (lines.length > 0) {
        return lines.join('\n').replace(/\n{2,}/g, '\n').trim()
      }
      return null
    }
    // Fallback: search raw text
    const raw = storageDocToPlainText(desc)
    const match = raw.match(/Acceptance Criteria[:\-\s]*([\s\S]*?)(?:\n{2,}|$)/i)
    if (match) return match[1].trim()
    return null
  }

  if (typeof desc === 'string') {
    const match = desc.match(/Acceptance Criteria[:\-\s]*([\s\S]*?)(?:\n{2,}|$)/i)
    if (match) return match[1].trim()
  }

  return null
}

/**
 * GET /issue?issueId=PROJ-123
 * Returns a normalized Jira issue payload with optional acceptanceCriteria extraction.
 */
jiraRouter.get('/issue', async (req: express.Request, res: express.Response) => {
  try {
    const issueId = String(req.query.issueId || '').trim()
    if (!issueId) {
      return res.status(400).json({ error: 'Missing issueId query parameter' })
    }

    const JIRA_BASE_URL = (process.env.JIRA_BASE_URL || '').replace(/\/$/, '')
    const JIRA_EMAIL = process.env.JIRA_EMAIL
    const JIRA_API_TOKEN = process.env.JIRA_API_TOKEN
    const JIRA_API_TOKEN_ONLY = process.env.JIRA_API_TOKEN_ONLY
    const JIRA_ACCEPTANCE_FIELD = process.env.JIRA_ACCEPTANCE_FIELD

    if (!JIRA_BASE_URL) {
      return res.status(500).json({ error: 'JIRA_BASE_URL is not configured on the server' })
    }

    const fields: string[] = ['summary', 'description']
    if (JIRA_ACCEPTANCE_FIELD) fields.push(JIRA_ACCEPTANCE_FIELD)

    const endpoint = `${JIRA_BASE_URL}/rest/api/3/issue/${encodeURIComponent(issueId)}?fields=${fields.join(',')}`
    console.log('Jira endpoint:', endpoint)

    const headers: Record<string, string> = { 'Accept': 'application/json' }
    if (JIRA_API_TOKEN_ONLY) {
      headers['Authorization'] = `Bearer ${JIRA_API_TOKEN_ONLY}`
    } else if (JIRA_EMAIL && JIRA_API_TOKEN) {
      const basic = Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64')
      headers['Authorization'] = `Basic ${basic}`
    } else {
      return res.status(500).json({ error: 'JIRA credentials not configured on server' })
    }

    console.log('Jira auth header present:', !!headers['Authorization'])

    const response = await fetch(endpoint, { method: 'GET', headers })

    if (response.status === 404) {
      return res.status(404).json({ error: 'Issue not found' })
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      return res.status(502).json({ error: `Jira API error: ${response.status} ${response.statusText}`, details: body })
    }

    const data = await response.json().catch(() => ({})) as any
    console.log(`Response ********`, JSON.stringify(data))
    const fieldsObj = data.fields || {}
    const summary = fieldsObj.summary ?? ''

    // Convert description to plain text when possible
    const rawDescription = fieldsObj.description ?? null
    const description = fieldsObj.description?.content?.[0]?.content?.[0]?.text || null

    // Extract acceptance criteria (custom field preferred, otherwise parse description)
    let acceptanceCriteria: string | null = null
    if (JIRA_ACCEPTANCE_FIELD && fieldsObj[JIRA_ACCEPTANCE_FIELD]) {
      acceptanceCriteria = String(fieldsObj[JIRA_ACCEPTANCE_FIELD])
    } else {
      acceptanceCriteria = extractAcceptanceCriteriaFromDescription(rawDescription)
    }

    return res.json({
      issueId: data.id,
      key: data.key,
      summary,
      description,
      acceptanceCriteria,
      fields: fieldsObj
    })
  } catch (err) {
    console.error('Error in jira route:', err)
    return res.status(500).json({ error: 'Internal server error' })
  }
})
