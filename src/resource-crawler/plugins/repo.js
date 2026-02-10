/**
 * Repository Plugin
 * 
 * Fetches metadata from GitHub repos (no full clone in MVP):
 * - name, description, stars, language, last_commit
 * - README headings + keywords (capped at 200KB)
 */

export async function repoPlugin(seed, utils) {
  const { fetchWithTimeout, redactSecrets, truncateText } = utils;
  const { url, name, description, tags } = seed;
  
  const result = {
    resource_type: 'repo',
    source_url: url,
    name: name || extractRepoName(url),
    description: description || '',
    tags: tags || [],
    data: null,
    discovered_at: new Date().toISOString(),
    success: false,
    error_code: null,
  };
  
  try {
    console.log(`[repo] Fetching ${url}`);
    
    // Extract owner/repo from GitHub URL
    const match = url.match(/github\.com\/([^\/]+)\/([^\/]+)/);
    if (!match) {
      result.error_code = 'INVALID_URL';
      result.description = 'Not a GitHub URL';
      return result;
    }
    
    const [, owner, repo] = match;
    const repoName = repo.replace(/\.git$/, '');
    
    // Fetch repo metadata from GitHub API
    const apiUrl = `https://api.github.com/repos/${owner}/${repoName}`;
    const response = await fetchWithTimeout(apiUrl);
    
    if (!response.ok) {
      result.error_code = 'FETCH_FAILED';
      result.description = `GitHub API returned ${response.status}`;
      return result;
    }
    
    const repoData = await response.json();
    
    result.name = repoData.name || repoName;
    result.description = truncateText(redactSecrets(repoData.description || description || ''), 1000);
    
    // Extract topics as tags
    const topics = repoData.topics || [];
    result.tags = [...new Set([...(tags || []), ...topics])];
    
    result.data = {
      repo_url: repoData.html_url || url,
      stars: repoData.stargazers_count || 0,
      forks: repoData.forks_count || 0,
      language: repoData.language || 'Unknown',
      last_commit: repoData.pushed_at || null,
      default_branch: repoData.default_branch || 'main',
      license: repoData.license?.name || null,
      open_issues: repoData.open_issues_count || 0,
      watchers: repoData.watchers_count || 0,
      topics: topics,
    };
    
    // Try to fetch README (optional)
    try {
      const readmeUrl = `https://raw.githubusercontent.com/${owner}/${repoName}/${repoData.default_branch || 'main'}/README.md`;
      const readmeResponse = await fetchWithTimeout(readmeUrl);
      if (readmeResponse.ok) {
        let readme = await readmeResponse.text();
        if (readme.length > 200000) {
          readme = readme.substring(0, 200000);
        }
        
        // Extract headings
        const headings = [];
        const headingMatches = readme.matchAll(/^#+\s+(.+)$/gm);
        for (const m of headingMatches) {
          headings.push(m[1].trim());
          if (headings.length >= 20) break;
        }
        
        result.data.readme_headings = headings;
        result.data.readme_preview = truncateText(redactSecrets(readme), 2000);
      }
    } catch (err) {
      // README fetch is optional
    }
    
    result.success = true;
    console.log(`[repo] Fetched ${result.name}: ${result.data.stars} stars, ${result.data.language}`);
    
  } catch (err) {
    console.error(`[repo] Error fetching ${url}:`, err.message);
    result.error_code = err.name === 'AbortError' ? 'TIMEOUT' : 'FETCH_ERROR';
    result.description = err.message;
  }
  
  return result;
}

function extractRepoName(url) {
  const match = url.match(/\/([^\/]+)\/?$/);
  return match ? match[1].replace(/\.git$/, '') : 'unknown';
}
